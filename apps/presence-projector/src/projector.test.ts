import {
  PresenceStaleEventSchema,
  TOPIC_NAMES,
  UserLastLocationSchema,
  type LocationUpdatedEvent,
} from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createLogger, createPresenceProjectorMetrics, getTracer } from '@llt/observability';
import { installInMemorySpanCapture } from '@llt/observability/testing';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryPresenceProjectionStore } from './presence-store.js';
import { PresenceProjector } from './projector.js';

const BASE_NOW = 1_800_000_000_000;

function locEvent(overrides: Partial<LocationUpdatedEvent> = {}): LocationUpdatedEvent {
  return {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: crypto.randomUUID(),
    occurredAt: (overrides.receivedAt ?? BASE_NOW) - 40,
    receivedAt: overrides.receivedAt ?? BASE_NOW,
    userId: 'alice-sub',
    displayName: 'Alice',
    position: { lat: 23.0225, lng: 72.5714, accuracyM: 10, headingDeg: null, speedMps: null },
    source: 'gps',
    ...overrides,
  };
}

describe('PresenceProjector (unit)', () => {
  it('[B1] sends poison records to the configured dlqTopic, not the hard-coded default', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const projector = new PresenceProjector({
      bus,
      store: new InMemoryPresenceProjectionStore(),
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      dlqTopic: 'custom.dlq',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => BASE_NOW,
    });
    await projector.start();
    await bus.publish({ topic: TOPIC_NAMES.LOCATION_UPDATES, key: 'x', value: '{not json' });
    expect(bus.getPublishedRecords('custom.dlq')).toHaveLength(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)).toHaveLength(0);
    await projector.stop();
  });

  it('updates presence, publishes compacted user-last-location, and commits offsets after write', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => BASE_NOW,
    });
    await projector.start();

    const res = await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent()),
    });

    expect(store.entries.get('alice-sub')?.lat).toBe(23.0225);
    const compacted = bus.getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION);
    expect(compacted).toHaveLength(1);
    expect(compacted[0]?.key).toBe('alice-sub');
    const parsedLast = UserLastLocationSchema.parse(JSON.parse(compacted[0]?.value ?? ''));
    expect(parsedLast.position.lat).toBe(23.0225);
    expect(
      bus.getCommittedOffset('presence-projector', TOPIC_NAMES.LOCATION_UPDATES, res.partition),
    ).toBe(res.offset);

    await projector.stop();
  });

  it('OUT OF ORDER (plan test 4): older receivedAt does not overwrite presence or user-last-location', async () => {
    let clock = BASE_NOW + 10_000;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => clock,
    });
    await projector.start();

    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(
        locEvent({
          receivedAt: BASE_NOW + 10_000,
          position: { lat: 23.05, lng: 72.6, accuracyM: 8, headingDeg: null, speedMps: null },
        }),
      ),
    });
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(
        locEvent({
          receivedAt: BASE_NOW + 5_000,
          position: { lat: 19.0, lng: 72.8, accuracyM: 8, headingDeg: null, speedMps: null },
        }),
      ),
    });

    expect(store.entries.get('alice-sub')?.lat).toBe(23.05);
    expect(projector.skippedOutOfOrder).toBe(1);
    // Only the newer location was written to the compacted topic.
    expect(bus.getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION)).toHaveLength(1);

    clock += 1_000;
    await projector.stop();
  });

  it('STALE SWEEP (plan test 8): removes users older than 30 s and emits presence.stale', async () => {
    let clock = BASE_NOW;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => clock,
    });
    await projector.start();

    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent({ receivedAt: BASE_NOW })),
    });

    // At +29.9 s: still fresh
    clock = BASE_NOW + 29_999;
    expect(await projector.sweepStale()).toBe(0);
    expect(store.entries.has('alice-sub')).toBe(true);

    // At +30.0 s: stale -> removed + presence.stale published
    clock = BASE_NOW + 30_000;
    expect(await projector.sweepStale()).toBe(1);
    expect(store.entries.has('alice-sub')).toBe(false);

    const presenceRecords = bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS);
    expect(presenceRecords).toHaveLength(1);
    const staleEvt = PresenceStaleEventSchema.parse(JSON.parse(presenceRecords[0]?.value ?? ''));
    expect(staleEvt.userId).toBe('alice-sub');
    expect(staleEvt.lastSeenAt).toBe(BASE_NOW);

    await projector.stop();
  });

  it('drops backlog records older than staleAfterMs on startup and routes poison messages to DLQ', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => BASE_NOW + 60_000,
    });
    await projector.start();

    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent({ receivedAt: BASE_NOW })), // 60 s old -> dropped
    });
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'poison',
      value: '{broken-json',
    });

    expect(projector.skippedStaleBacklog).toBe(1);
    expect(store.entries.size).toBe(0);
    expect(bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)).toHaveLength(1);

    await projector.stop();
  });

  it('STALE PUBLISH FAILURE: if publish fails on the 2nd of 3 stale users, 1st and 3rd emit while 2nd stays sweepable and emits on the next run', async () => {
    let clock = BASE_NOW;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => clock,
    });
    await projector.start();

    for (const userId of ['u1', 'u2', 'u3']) {
      await bus.publish({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        key: userId,
        value: JSON.stringify(locEvent({ userId, receivedAt: BASE_NOW })),
      });
    }

    clock = BASE_NOW + 31_000;
    const realPublish = bus.publish.bind(bus);
    let stalePublishCalls = 0;
    const spy = vi.spyOn(bus, 'publish').mockImplementation(async (rec) => {
      if (rec.topic === TOPIC_NAMES.PRESENCE_EVENTS) {
        stalePublishCalls += 1;
        if (stalePublishCalls === 2) {
          throw new Error('broker transiently unreachable');
        }
      }
      return realPublish(rec);
    });

    // Run 1: u1 succeeds, u2 fails, u3 succeeds -> 2 emitted, u2 remains in store!
    expect(await projector.sweepStale()).toBe(2);
    expect(store.entries.has('u1')).toBe(false);
    expect(store.entries.has('u2')).toBe(true);
    expect(store.entries.has('u3')).toBe(false);
    expect(await store.findStaleUsers(clock - 30_000)).toEqual([
      { userId: 'u2', lastSeenAt: BASE_NOW },
    ]);

    spy.mockRestore();

    // Run 2: u2 is retried, published, and removed cleanly.
    expect(await projector.sweepStale()).toBe(1);
    expect(store.entries.size).toBe(0);
    const emittedUsers = bus
      .getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)
      .map((r) => PresenceStaleEventSchema.parse(JSON.parse(r.value ?? '')).userId);
    expect(emittedUsers).toEqual(['u1', 'u3', 'u2']);

    await projector.stop();
  });

  it('OFFLINE TOMBSTONE: ignores in-flight location-updates with receivedAt <= offline occurredAt, then accepts newer updates', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => BASE_NOW + 10_000,
    });
    await projector.start();

    // 1. User stops sharing at t=10s (offline event arrives first from presence-events).
    await bus.publish({
      topic: TOPIC_NAMES.PRESENCE_EVENTS,
      key: 'alice-sub',
      value: JSON.stringify({
        schemaVersion: 1,
        type: 'presence.offline',
        eventId: crypto.randomUUID(),
        occurredAt: BASE_NOW + 10_000,
        userId: 'alice-sub',
        reason: 'stopped',
      }),
    });

    // 2. An in-flight location-update from t=9.5s (and t=10.0s) arrives AFTER the offline event.
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent({ receivedAt: BASE_NOW + 9_500 })),
    });
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent({ receivedAt: BASE_NOW + 10_000 })),
    });

    expect(store.entries.has('alice-sub')).toBe(false);
    expect(bus.getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION)).toHaveLength(0);
    expect(projector.skippedOutOfOrder).toBe(2);

    // 3. User starts sharing again at t=11s -> strictly newer than offlineAt -> reappears cleanly.
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(locEvent({ receivedAt: BASE_NOW + 11_000 })),
    });

    expect(store.entries.has('alice-sub')).toBe(true);
    expect(bus.getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION)).toHaveLength(1);

    await projector.stop();
  });

  it('SINK RETRY RESUME: resumes from failed message index without duplicating earlier DLQ records', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore();
    let failOnce = true;
    const origUpsert = store.upsertLocation.bind(store);
    vi.spyOn(store, 'upsertLocation').mockImplementation(async (entry, ttl) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('redis transient hiccup');
      }
      return origUpsert(entry, ttl);
    });

    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 35,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => BASE_NOW,
      baseBackoffMs: 1,
      maxBackoffMs: 5,
      sleep: async () => {},
    });

    const committed: string[] = [];
    await projector.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '0',
          key: 'bad',
          value: '{not-json',
          headers: {},
          timestamp: String(BASE_NOW),
        },
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '1',
          key: 'alice-sub',
          value: JSON.stringify(locEvent({ receivedAt: BASE_NOW })),
          headers: {},
          timestamp: String(BASE_NOW),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: () => {},
      resume: () => {},
    });

    // Poison message at index 0 was sent to DLQ only ONCE despite the sink retry on index 1.
    expect(bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)).toHaveLength(1);
    expect(store.entries.has('alice-sub')).toBe(true);
    expect(committed).toEqual(['1']);
  });

  it('[#8] stale-sweep leader lock: two projector replicas produce only one presence.stale per user and fail over on stop', async () => {
    let clock = BASE_NOW;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new InMemoryPresenceProjectionStore(() => clock);
    const makeProjector = (leaderId: string) =>
      new PresenceProjector({
        bus,
        store,
        locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
        presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
        lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
        groupId: 'presence-projector',
        staleAfterMs: 30_000,
        sweepIntervalMs: 60_000,
        sweepLockTtlMs: 15_000,
        leaderId,
        userTtlSec: 35,
        logger: createLogger({ service: 'test', level: 'silent' }),
        now: () => clock,
      });

    const p1 = makeProjector('projector-1');
    const p2 = makeProjector('projector-2');

    await store.upsertLocation(
      {
        userId: 'alice-sub',
        displayName: 'Alice',
        lat: 23.0225,
        lng: 72.5714,
        accuracyM: 10,
        headingDeg: null,
        speedMps: null,
        occurredAt: BASE_NOW - 20,
        receivedAt: BASE_NOW,
        eventId: crypto.randomUUID(),
        source: 'gps',
      },
      35,
    );

    clock = BASE_NOW + 35_000;
    const [n1, n2] = await Promise.all([p1.sweepStale(), p2.sweepStale()]);
    expect(n1 + n2).toBe(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(1);

    // Stop the leader so it releases the lock; replica 2 immediately takes over for the next stale user.
    const leader = n1 === 1 ? p1 : p2;
    const follower = n1 === 1 ? p2 : p1;
    await leader.stop();

    await store.upsertLocation(
      {
        userId: 'bob-sub',
        displayName: 'Bob',
        lat: 23.03,
        lng: 72.58,
        accuracyM: 10,
        headingDeg: null,
        speedMps: null,
        occurredAt: clock - 20,
        receivedAt: clock,
        eventId: crypto.randomUUID(),
        source: 'gps',
      },
      35,
    );
    clock += 35_000;
    expect(await follower.sweepStale()).toBe(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(2);
    await follower.stop();
  });

  it('[§5.6] attaches batch span links to producer spans, traces redis.geoadd, and never leaks lat/lng/raw sub in spans', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const bus = new InMemoryEventBus(1);
      await bus.connect();
      const store = new InMemoryPresenceProjectionStore(() => BASE_NOW);
      const metrics = createPresenceProjectorMetrics('presence-projector-test');
      const projector = new PresenceProjector({
        bus,
        store,
        locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
        presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
        lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
        groupId: 'presence-projector',
        staleAfterMs: 30_000,
        sweepIntervalMs: 60_000,
        userTtlSec: 35,
        logger: createLogger({ service: 'test', level: 'silent' }),
        metrics,
        now: () => BASE_NOW,
      });
      await projector.start();

      const rawSub = 'raw-pp-oidc-sub-bob';
      const tracer = getTracer('producer-test');
      let producerSpanId = '';
      await tracer.startActiveSpan('kafka.produce', async (span) => {
        producerSpanId = span.spanContext().spanId;
        await bus.publish({
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          key: rawSub,
          value: JSON.stringify(
            locEvent({
              userId: rawSub,
              position: {
                lat: 23.022577,
                lng: 72.571466,
                accuracyM: 10,
                headingDeg: null,
                speedMps: null,
              },
            }),
          ),
        });
        span.end();
      });

      const spans = capture.getSpans();
      const consumeSpan = spans.find((s) => s.name === 'kafka.consume');
      const redisSpan = spans.find((s) => s.name === 'redis.geoadd');
      expect(consumeSpan).toBeDefined();
      expect(redisSpan).toBeDefined();
      expect(consumeSpan!.links.some((l) => l.context.spanId === producerSpanId)).toBe(true);

      for (const span of spans) {
        for (const [k, v] of Object.entries(span.attributes)) {
          expect(k.toLowerCase()).not.toContain('lat');
          expect(k.toLowerCase()).not.toContain('lng');
          expect(String(v)).not.toContain(rawSub);
          expect(String(v)).not.toContain('23.022577');
          expect(String(v)).not.toContain('72.571466');
        }
      }

      const prom = await metrics.registry.metrics();
      expect(prom).toContain(
        'events_consumed_total{group="presence-projector",service="presence-projector-test"} 1',
      );
      await projector.stop();
    } finally {
      await capture.restore();
    }
  });
});
