import type { LocationUpdatedEvent } from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import { describe, expect, it, vi } from 'vitest';
import { Broadcaster } from './broadcaster.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const NOW = 10_000; // the fake "current time"; test records use receivedAt values at or below it

function event(userId: string, lat: number, receivedAt: number): LocationUpdatedEvent {
  return {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: crypto.randomUUID(),
    occurredAt: receivedAt - 5,
    receivedAt,
    userId,
    displayName: userId.toUpperCase(),
    position: { lat, lng: 72.5, accuracyM: null, headingDeg: null, speedMps: null },
    source: 'gps',
  };
}

async function setup(
  groupId = 'broadcaster-gateway-1',
  bus = new InMemoryEventBus(3),
  now = NOW,
  dlqTopic?: string,
) {
  await bus.connect();
  const emitted: { room: string; event: string; payload: unknown }[] = [];
  const io = {
    to: (room: string) => ({
      emit: (ev: string, payload: unknown) => {
        emitted.push({ room, event: ev, payload });
        return true;
      },
    }),
  };
  const broadcaster = new Broadcaster({
    bus,
    io: io as never,
    topic: 'location-updates',
    groupId,
    flushIntervalMs: 60_000, // flushed by hand so the tests are deterministic
    staleAfterMs: 30_000,
    now: () => now,
    logger,
    ...(dlqTopic ? { dlqTopic } : {}),
  });
  await broadcaster.start();
  const publish = (e: LocationUpdatedEvent) =>
    bus.publish({ topic: 'location-updates', key: e.userId, value: JSON.stringify(e) });
  return { bus, broadcaster, emitted, publish };
}

describe('Broadcaster', () => {
  it('sends one batch to the authenticated room with the newest entry per user', async () => {
    const { broadcaster, emitted, publish } = await setup();
    await publish(event('alice', 1, 1_000));
    await publish(event('alice', 2, 2_000));
    await publish(event('alice', 3, 3_000));
    await publish(event('bob', 9, 1_500));
    broadcaster.flush();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ room: 'authenticated', event: 'location:batch' });
    const batch = emitted[0]!.payload as { userId: string; lat: number }[];
    expect(batch).toHaveLength(2);
    expect(batch.find((e) => e.userId === 'alice')?.lat).toBe(3);
    expect(batch.find((e) => e.userId === 'bob')?.lat).toBe(9);
  });

  it('does not let an older record overwrite a newer one', async () => {
    const { broadcaster, emitted, publish } = await setup();
    await publish(event('alice', 5, 5_000));
    await publish(event('alice', 1, 1_000)); // late arrival
    broadcaster.flush();
    expect((emitted[0]!.payload as { lat: number }[])[0]?.lat).toBe(5);
  });

  it('emits nothing when nothing arrived, and clears the buffer after each flush', async () => {
    const { broadcaster, emitted, publish } = await setup();
    broadcaster.flush();
    expect(emitted).toHaveLength(0);
    await publish(event('alice', 1, 1_000));
    broadcaster.flush();
    broadcaster.flush();
    expect(emitted).toHaveLength(1);
  });

  it('copies partition and offset into the entry', async () => {
    const { broadcaster, emitted, publish } = await setup();
    const ack = await publish(event('alice', 1, 1_000));
    broadcaster.flush();
    expect(emitted[0]!.payload).toEqual([
      expect.objectContaining({ partition: ack.partition, offset: ack.offset }),
    ]);
  });

  it('sends a poison record to the DLQ and keeps consuming', async () => {
    const { bus, broadcaster, emitted, publish } = await setup();
    const dlq = vi.spyOn(bus, 'publishDlq');
    await bus.publish({ topic: 'location-updates', key: 'x', value: '{not json' });
    await bus.publish({
      topic: 'location-updates',
      key: 'y',
      value: JSON.stringify({ ...event('mallory', 1, 1), extra: 'field' }), // strict schema rejects it
    });
    await publish(event('alice', 1, 1_000));
    broadcaster.flush();

    expect(dlq).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(1);
    expect((emitted[0]!.payload as { userId: string }[]).map((e) => e.userId)).toEqual(['alice']);
  });

  it('[B1] sends poison records to the configured dlqTopic, not the hard-coded default', async () => {
    const { bus } = await setup('broadcaster-dlq', new InMemoryEventBus(3), NOW, 'custom.dlq');
    await bus.publish({ topic: 'location-updates', key: 'x', value: '{not json' });
    expect(bus.getPublishedRecords('custom.dlq')).toHaveLength(1);
    expect(bus.getPublishedRecords('location-updates.dlq')).toHaveLength(0);
  });

  it('STALE: drops records older than staleAfterMs (a restarted pod must not replay its backlog as live)', async () => {
    const now = 100_000;
    const { broadcaster, emitted, publish } = await setup(undefined, undefined, now);
    await publish(event('old', 1, now - 30_001)); // just over the limit
    await publish(event('edge', 2, now - 30_000)); // exactly at the limit is still shown
    await publish(event('fresh', 3, now - 100));
    broadcaster.flush();

    const users = (emitted[0]!.payload as { userId: string }[]).map((e) => e.userId).sort();
    expect(users).toEqual(['edge', 'fresh']);
    expect(broadcaster.skippedStale).toBe(1);
  });

  it('STALE: a backlog made only of old records sends nothing at all', async () => {
    const now = 200_000;
    const { broadcaster, emitted, publish } = await setup(undefined, undefined, now);
    for (let i = 0; i < 5; i++) await publish(event(`user${i}`, i, now - 60_000 - i));
    broadcaster.flush();
    expect(emitted).toHaveLength(0);
    expect(broadcaster.skippedStale).toBe(5);
  });

  it('ignores tombstones', async () => {
    const { bus, broadcaster, emitted } = await setup();
    await bus.publish({ topic: 'location-updates', key: 'alice', value: null });
    broadcaster.flush();
    expect(emitted).toHaveLength(0);
  });

  it('FAN-OUT: broadcasters in different groups each get every event (one group per pod)', async () => {
    const bus = new InMemoryEventBus(3);
    const pod1 = await setup('broadcaster-gateway-1', bus);
    const pod2 = await setup('broadcaster-gateway-2', bus);
    await pod1.publish(event('alice', 1, 1_000));
    pod1.broadcaster.flush();
    pod2.broadcaster.flush();
    expect(pod1.emitted).toHaveLength(1);
    expect(pod2.emitted).toHaveLength(1);
  });

  it('stop() flushes what is waiting', async () => {
    const { broadcaster, emitted, publish } = await setup();
    await publish(event('alice', 1, 1_000));
    await broadcaster.stop();
    expect(emitted).toHaveLength(1);
  });

  it('consumes presence.offline and presence.stale from presence-events, evicts pending batch entry, and emits user:offline', async () => {
    const { bus, broadcaster, emitted, publish } = await setup();
    // Alice has a buffered location waiting for the next 150 ms flush...
    await publish(event('alice', 23.02, 5_000));

    // ...then she stops sharing before the flush fires:
    await bus.publish({
      topic: 'presence-events',
      key: 'alice',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.offline',
        eventId: crypto.randomUUID(),
        occurredAt: 6_000,
        userId: 'alice',
        reason: 'stopped',
      }),
    });

    // And Bob goes stale from the projector sweep:
    await bus.publish({
      topic: 'presence-events',
      key: 'bob',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.stale',
        eventId: crypto.randomUUID(),
        occurredAt: 7_000,
        userId: 'bob',
        lastSeenAt: 1_000,
      }),
    });

    // Old backlog presence event (> staleAfterMs) is skipped on a pod whose clock is 90 s ahead:
    const lateNowBroadcaster = await setup('broadcaster-late', new InMemoryEventBus(3), 100_000);
    await lateNowBroadcaster.bus.publish({
      topic: 'presence-events',
      key: 'ghost',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.offline',
        eventId: crypto.randomUUID(),
        occurredAt: 10_000, // 90 s old on lateNowBroadcaster -> dropped
        userId: 'ghost',
        reason: 'disconnected',
      }),
    });

    // Flushing now must NOT emit Alice's evicted location:batch!
    broadcaster.flush();

    expect(emitted.filter((e) => e.event === 'location:batch')).toHaveLength(0);
    expect(emitted.filter((e) => e.event === 'user:offline')).toEqual([
      {
        room: 'authenticated',
        event: 'user:offline',
        payload: { userId: 'alice', reason: 'stopped' },
      },
      { room: 'authenticated', event: 'user:offline', payload: { userId: 'bob', reason: 'stale' } },
    ]);
    expect(lateNowBroadcaster.emitted).toHaveLength(0);
    expect(lateNowBroadcaster.broadcaster.skippedStale).toBe(1);
  });

  it('drops in-flight location-updates received at or before presence.offline occurredAt, then accepts newer updates', async () => {
    const { bus, broadcaster, emitted } = await setup(
      'broadcaster-offline-race',
      undefined,
      10_000,
    );

    // 1. Offline arrives first from presence-events at t=8_000.
    await bus.publish({
      topic: 'presence-events',
      key: 'alice',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.offline',
        eventId: crypto.randomUUID(),
        occurredAt: 8_000,
        userId: 'alice',
        reason: 'stopped',
      }),
    });

    // 2. In-flight location-updates from t=7_500 and t=8_000 arrive afterward -> must be dropped.
    await bus.publish({
      topic: 'location-updates',
      key: 'alice',
      value: JSON.stringify(event('alice', 23.01, 7_500)),
    });
    await bus.publish({
      topic: 'location-updates',
      key: 'alice',
      value: JSON.stringify(event('alice', 23.02, 8_000)),
    });
    broadcaster.flush();
    expect(emitted.filter((e) => e.event === 'location:batch')).toHaveLength(0);

    // 3. User starts sharing again at t=9_000 -> strictly newer than offlineAt -> emitted.
    await bus.publish({
      topic: 'location-updates',
      key: 'alice',
      value: JSON.stringify(event('alice', 23.03, 9_000)),
    });
    broadcaster.flush();
    const batches = emitted.filter((e) => e.event === 'location:batch');
    expect(batches).toHaveLength(1);
  });

  it('[B4] ignores presence.offline and presence.stale older than the newest location seen for that user, keeping their pending update', async () => {
    const { bus, broadcaster, emitted, publish } = await setup(
      'broadcaster-b4',
      new InMemoryEventBus(3),
      10_000,
    );

    // User sends a fresh location at t=9_000 (currently buffered in pending).
    await publish(event('alice', 23.05, 9_000));

    // A late presence.offline (occurredAt=8_000) and presence.stale (lastSeenAt=8_500) arrive
    // AFTER the t=9_000 update -> both must be ignored so Alice's live marker is not hidden!
    await bus.publish({
      topic: 'presence-events',
      key: 'alice',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.offline',
        eventId: crypto.randomUUID(),
        occurredAt: 8_000,
        userId: 'alice',
        reason: 'disconnected',
      }),
    });
    await bus.publish({
      topic: 'presence-events',
      key: 'alice',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.stale',
        eventId: crypto.randomUUID(),
        occurredAt: 9_500,
        userId: 'alice',
        lastSeenAt: 8_500,
      }),
    });

    broadcaster.flush();
    expect(emitted.filter((e) => e.event === 'user:offline')).toHaveLength(0);
    const batches = emitted.filter((e) => e.event === 'location:batch');
    expect(batches).toHaveLength(1);
    expect((batches[0]!.payload as { userId: string; lat: number }[])[0]).toMatchObject({
      userId: 'alice',
      lat: 23.05,
    });
  });
});
