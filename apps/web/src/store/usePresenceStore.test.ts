import type { PresenceEntry } from '@llt/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { OWN_ECHO_TIMEOUT_MS, usePresenceStore } from './usePresenceStore.js';

function makeEntry(overrides: Partial<PresenceEntry> = {}): PresenceEntry {
  return {
    userId: 'bob-sub',
    displayName: 'Bob Customer',
    lat: 23.0225,
    lng: 72.5714,
    accuracyM: 8,
    headingDeg: 90,
    speedMps: 3.5,
    occurredAt: 1_000_000,
    receivedAt: 1_000_050,
    eventId: '11111111-1111-4111-8111-111111111111',
    source: 'gps',
    partition: 0,
    offset: '42',
    ...overrides,
  };
}

describe('usePresenceStore', () => {
  beforeEach(() => {
    usePresenceStore.getState().reset();
  });

  it('dedupes identical eventId and drops out-of-order entries with older receivedAt', () => {
    const store = usePresenceStore.getState();
    const first = makeEntry({
      eventId: '11111111-1111-4111-8111-111111111111',
      lat: 23.01,
      receivedAt: 2_000,
    });
    store.applyBatch([first], 10_000);
    expect(usePresenceStore.getState().peers['bob-sub']?.entry.lat).toBe(23.01);

    // Same eventId -> ignored even with newer receivedAt
    store.applyBatch(
      [makeEntry({ eventId: first.eventId, lat: 23.99, receivedAt: 3_000 })],
      11_000,
    );
    expect(usePresenceStore.getState().peers['bob-sub']?.entry.lat).toBe(23.01);
    expect(usePresenceStore.getState().peers['bob-sub']?.localArrivedAt).toBe(10_000);

    // Older receivedAt with different eventId -> ignored
    store.applyBatch(
      [
        makeEntry({
          eventId: '22222222-2222-4222-8222-222222222222',
          lat: 23.88,
          receivedAt: 1_500,
        }),
      ],
      12_000,
    );
    expect(usePresenceStore.getState().peers['bob-sub']?.entry.lat).toBe(23.01);

    // Newer receivedAt with new eventId -> applied and appended to trail
    store.applyBatch(
      [
        makeEntry({
          eventId: '33333333-3333-4333-8333-333333333333',
          lat: 23.02,
          receivedAt: 2_500,
        }),
      ],
      13_000,
    );
    const updated = usePresenceStore.getState().peers['bob-sub'];
    expect(updated?.entry.lat).toBe(23.02);
    expect(updated?.localArrivedAt).toBe(13_000);
    expect(updated?.trail).toHaveLength(2);
  });

  it('replaces the entire peer store on presence:snapshot, removing missing peers', () => {
    const store = usePresenceStore.getState();
    store.applyBatch(
      [
        makeEntry({ userId: 'bob-sub', displayName: 'Bob' }),
        makeEntry({
          userId: 'carol-sub',
          displayName: 'Carol',
          eventId: '44444444-4444-4444-8444-444444444444',
        }),
      ],
      5_000,
    );
    expect(Object.keys(usePresenceStore.getState().peers).sort()).toEqual(['bob-sub', 'carol-sub']);

    // Snapshot on reconnect contains only carol -> bob must be removed
    store.applySnapshot(
      [
        makeEntry({
          userId: 'carol-sub',
          displayName: 'Carol',
          eventId: '55555555-5555-4555-8555-555555555555',
        }),
      ],
      9_000,
    );
    expect(Object.keys(usePresenceStore.getState().peers)).toEqual(['carol-sub']);
    expect(usePresenceStore.getState().peers['carol-sub']?.localArrivedAt).toBe(9_000);
  });

  it('fades and removes peers using LOCAL arrival time and server-provided settings (ignores server clock skew)', () => {
    const store = usePresenceStore.getState();
    store.setSettings({
      sendIntervalMs: 3_000,
      minIntervalMs: 1_000,
      heartbeatMs: 15_000,
      staleFadeMs: 20_000,
      staleAfterMs: 25_000,
      clientRemoveMs: 30_000,
    });

    // Simulate a badly skewed server receivedAt (1 hour in the past) — local arrival time must win!
    const localArrival = 100_000;
    store.applyBatch([makeEntry({ receivedAt: localArrival - 3_600_000 })], localArrival);

    // 19.9 s after local receipt -> still fresh
    store.sweepStale(localArrival + 19_999);
    expect(usePresenceStore.getState().peers['bob-sub']?.isStale).toBe(false);

    // 20 s after local receipt -> marked stale (faded)
    store.sweepStale(localArrival + 20_000);
    expect(usePresenceStore.getState().peers['bob-sub']?.isStale).toBe(true);

    // 30 s after local receipt -> removed
    const res = store.sweepStale(localArrival + 30_000);
    expect(res.removedUserIds).toEqual(['bob-sub']);
    expect(usePresenceStore.getState().peers['bob-sub']).toBeUndefined();
  });

  it('confirms own marker on Kafka echo, computes same-device latency, and marks "Not confirmed" after 10 s without echo', () => {
    const store = usePresenceStore.getState();
    store.setCurrentUserId('alice-sub');
    store.setSharing(true);

    const eventId1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    store.recordOwnSend(eventId1, 10_000);
    expect(usePresenceStore.getState().selfEcho.status).toBe('pending');

    // Echo comes back 145 ms later -> confirmed + latency recorded
    store.applyBatch(
      [
        makeEntry({
          userId: 'alice-sub',
          displayName: 'Alice Rider',
          eventId: eventId1,
          receivedAt: 99_999, // arbitrary server clock; RTT must use local clock delta
          partition: 2,
          offset: '108',
        }),
      ],
      10_145,
    );

    const confirmed = usePresenceStore.getState().selfEcho;
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.avgLatencyMs).toBe(145);
    expect(confirmed.lastPartition).toBe(2);
    expect(confirmed.lastOffset).toBe('108');

    // Now send another update whose echo never arrives
    const eventId2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    store.recordOwnSend(eventId2, 20_000);

    // At +9.9 s still not unconfirmed
    const beforeTimeout = store.sweepStale(20_000 + OWN_ECHO_TIMEOUT_MS - 1);
    expect(beforeTimeout.markedUnconfirmed).toBe(false);
    expect(usePresenceStore.getState().selfEcho.status).toBe('confirmed');

    // At +10 s -> marked "unconfirmed" ("Not confirmed" on status pill)
    const atTimeout = store.sweepStale(20_000 + OWN_ECHO_TIMEOUT_MS);
    expect(atTimeout.markedUnconfirmed).toBe(true);
    expect(usePresenceStore.getState().selfEcho.status).toBe('unconfirmed');

    // When a later echo arrives, status recovers to confirmed
    store.applyBatch(
      [
        makeEntry({
          userId: 'alice-sub',
          displayName: 'Alice Rider',
          eventId: eventId2,
          receivedAt: 100_500,
        }),
      ],
      31_000,
    );
    expect(usePresenceStore.getState().selfEcho.status).toBe('confirmed');
  });

  it('removes peer immediately on user:offline', () => {
    const store = usePresenceStore.getState();
    store.applyBatch([makeEntry({ userId: 'bob-sub' })], 1_000);
    expect(usePresenceStore.getState().peers['bob-sub']).toBeDefined();

    const removed = store.applyUserOffline('bob-sub', 'stopped', 2_000);
    expect(removed?.entry.userId).toBe('bob-sub');
    expect(usePresenceStore.getState().peers['bob-sub']).toBeUndefined();
  });
});
