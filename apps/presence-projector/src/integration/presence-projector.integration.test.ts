import { TOPIC_NAMES, type LocationUpdatedEvent, type PresenceOfflineEvent } from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESENCE_KEYS, RedisPresenceProjectionStore } from '../presence-store.js';
import { PresenceProjector } from '../projector.js';

const BASE_NOW = 1_800_000_000_000;

function makeLocation(overrides: Partial<LocationUpdatedEvent> = {}): LocationUpdatedEvent {
  return {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: crypto.randomUUID(),
    occurredAt: (overrides.receivedAt ?? BASE_NOW) - 30,
    receivedAt: overrides.receivedAt ?? BASE_NOW,
    userId: 'alice-sub',
    displayName: 'Alice Rider',
    position: { lat: 23.0225, lng: 72.5714, accuracyM: 9, headingDeg: 180, speedMps: 3.5 },
    source: 'gps',
    ...overrides,
  };
}

describe('presence-projector integration (real Redis)', () => {
  let container: StartedRedisContainer;
  let redis: Redis;

  beforeAll(async () => {
    container = await new RedisContainer('redis:7-alpine').start();
    redis = new Redis(container.getConnectionUrl());
  });

  afterAll(async () => {
    redis?.disconnect();
    await container?.stop();
  });

  beforeEach(async () => {
    await redis.flushall();
  });

  it('writes Redis GEO + hash with 35 s TTL, rejects out-of-order updates, and sweeps stale users atomically', async () => {
    let clock = BASE_NOW + 10_000;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new RedisPresenceProjectionStore(redis);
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
        makeLocation({
          receivedAt: BASE_NOW + 10_000,
          position: { lat: 23.0225, lng: 72.5714, accuracyM: 9, headingDeg: 180, speedMps: 3.5 },
        }),
      ),
    });

    const hash = await redis.hgetall(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`);
    expect(hash['displayName']).toBe('Alice Rider');
    expect(Number(hash['lat'])).toBeCloseTo(23.0225, 4);
    const ttl = await redis.ttl(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`);
    expect(ttl).toBeGreaterThan(30);
    expect(ttl).toBeLessThanOrEqual(35);

    const geoPos = await redis.geopos(PRESENCE_KEYS.GEO, 'alice-sub');
    expect(Number(geoPos[0]?.[0])).toBeCloseTo(72.5714, 3);
    expect(Number(geoPos[0]?.[1])).toBeCloseTo(23.0225, 3);

    // Out-of-order older event must NOT overwrite Redis hash or GEO.
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(
        makeLocation({
          receivedAt: BASE_NOW + 2_000,
          position: { lat: 19.076, lng: 72.8777, accuracyM: 9, headingDeg: 0, speedMps: 0 },
        }),
      ),
    });
    const hashAfterOld = await redis.hgetall(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`);
    expect(Number(hashAfterOld['lat'])).toBeCloseTo(23.0225, 4);

    // Advance past 30 s server stale threshold -> sweep removes GEO + hash and publishes presence.stale
    clock = BASE_NOW + 40_001;
    expect(await projector.sweepStale()).toBe(1);
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(0);
    expect(await redis.zscore(PRESENCE_KEYS.GEO, 'alice-sub')).toBeNull();
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(1);

    await projector.stop();
  });

  it('removes user on presence.offline unless a newer location arrived after the offline timestamp', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new RedisPresenceProjectionStore(redis);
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

    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(makeLocation({ receivedAt: BASE_NOW + 10_000 })),
    });

    // Older offline event (t=5s < location t=10s) is ignored!
    const staleOffline: PresenceOfflineEvent = {
      schemaVersion: 1,
      type: 'presence.offline',
      eventId: crypto.randomUUID(),
      occurredAt: BASE_NOW + 5_000,
      userId: 'alice-sub',
      reason: 'disconnected',
    };
    await bus.publish({
      topic: TOPIC_NAMES.PRESENCE_EVENTS,
      key: 'alice-sub',
      value: JSON.stringify(staleOffline),
    });
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(1);

    // Newer offline event (t=12s >= location t=10s) removes Alice cleanly.
    const freshOffline: PresenceOfflineEvent = {
      ...staleOffline,
      eventId: crypto.randomUUID(),
      occurredAt: BASE_NOW + 12_000,
      reason: 'stopped',
    };
    await bus.publish({
      topic: TOPIC_NAMES.PRESENCE_EVENTS,
      key: 'alice-sub',
      value: JSON.stringify(freshOffline),
    });
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(0);

    await projector.stop();
  });

  it('real Redis: keeps unpublished stale user in Redis when 2nd of 3 publishes fails, and emits on the next sweep', async () => {
    let clock = BASE_NOW;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new RedisPresenceProjectionStore(redis);
    const projector = new PresenceProjector({
      bus,
      store,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      userTtlSec: 120,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => clock,
    });
    await projector.start();

    for (const [idx, userId] of ['u1', 'u2', 'u3'].entries()) {
      await bus.publish({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        key: userId,
        value: JSON.stringify(makeLocation({ userId, receivedAt: BASE_NOW + idx })),
      });
    }

    clock = BASE_NOW + 35_000;
    const realPublish = bus.publish.bind(bus);
    let staleAttempt = 0;
    const spy = vi.spyOn(bus, 'publish').mockImplementation(async (rec) => {
      if (rec.topic === TOPIC_NAMES.PRESENCE_EVENTS) {
        staleAttempt += 1;
        if (staleAttempt === 2) throw new Error('kafka broker down');
      }
      return realPublish(rec);
    });

    expect(await projector.sweepStale()).toBe(2);
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}u1`)).toBe(0);
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}u2`)).toBe(1);
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}u3`)).toBe(0);
    expect(await redis.zscore(PRESENCE_KEYS.LAST_SEEN, 'u2')).not.toBeNull();
    expect(await redis.zscore(PRESENCE_KEYS.GEO, 'u2')).not.toBeNull();

    spy.mockRestore();

    expect(await projector.sweepStale()).toBe(1);
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}u2`)).toBe(0);
    expect(await redis.zscore(PRESENCE_KEYS.LAST_SEEN, 'u2')).toBeNull();
    expect(await redis.zscore(PRESENCE_KEYS.GEO, 'u2')).toBeNull();
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(3);

    await projector.stop();
  });

  it('[A3] real Redis: a lagging pre-erase location after the erase tombstone creates no presence entry and no user-last-location record', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new RedisPresenceProjectionStore(redis);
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

    // The gateway erase path wrote this tombstone at the DB erase time (BASE_NOW + 9_000).
    await redis.set(
      `${PRESENCE_KEYS.OFFLINE_PREFIX}alice-sub`,
      String(BASE_NOW + 9_000),
      'EX',
      120,
    );

    // A pre-erase event (receivedAt before the erase time) is still lagging in Kafka.
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(makeLocation({ receivedAt: BASE_NOW + 8_000 })),
    });

    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(0);
    expect(await redis.zscore(PRESENCE_KEYS.GEO, 'alice-sub')).toBeNull();
    expect(await redis.zscore(PRESENCE_KEYS.LAST_SEEN, 'alice-sub')).toBeNull();
    const compacted = bus
      .getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION)
      .filter((r) => r.value !== null);
    expect(compacted).toHaveLength(0);

    await projector.stop();
  });

  it('real Redis: writes offline tombstone with TTL so in-flight pre-offline locations do not resurrect a ghost marker', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store = new RedisPresenceProjectionStore(redis, 90);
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

    // Apply offline at t=10s first (simulating presence-events winning the cross-topic race).
    const offlineEvt: PresenceOfflineEvent = {
      schemaVersion: 1,
      type: 'presence.offline',
      eventId: crypto.randomUUID(),
      occurredAt: BASE_NOW + 10_000,
      userId: 'alice-sub',
      reason: 'stopped',
    };
    await bus.publish({
      topic: TOPIC_NAMES.PRESENCE_EVENTS,
      key: 'alice-sub',
      value: JSON.stringify(offlineEvt),
    });

    const tombstoneTtl = await redis.ttl(`${PRESENCE_KEYS.OFFLINE_PREFIX}alice-sub`);
    expect(tombstoneTtl).toBeGreaterThan(60);
    expect(tombstoneTtl).toBeLessThanOrEqual(90);

    // Late in-flight location with receivedAt < offlineAt must NOT re-add Alice to Redis!
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(makeLocation({ receivedAt: BASE_NOW + 9_000 })),
    });
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(0);
    expect(await redis.zscore(PRESENCE_KEYS.GEO, 'alice-sub')).toBeNull();
    expect(await redis.zscore(PRESENCE_KEYS.LAST_SEEN, 'alice-sub')).toBeNull();

    // A genuinely new location AFTER offlineAt clears the tombstone and puts Alice back online.
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(makeLocation({ receivedAt: BASE_NOW + 10_500 })),
    });
    expect(await redis.exists(`${PRESENCE_KEYS.USER_PREFIX}alice-sub`)).toBe(1);
    expect(await redis.exists(`${PRESENCE_KEYS.OFFLINE_PREFIX}alice-sub`)).toBe(0);

    await projector.stop();
  });

  it('[#8] real Redis: two presence-projector replicas emit exactly one presence.stale per user and transfer lock on stop', async () => {
    let clock = BASE_NOW;
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const store1 = new RedisPresenceProjectionStore(redis);
    const store2 = new RedisPresenceProjectionStore(redis);

    const p1 = new PresenceProjector({
      bus,
      store: store1,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      sweepLockTtlMs: 15_000,
      leaderId: 'projector-1',
      userTtlSec: 120,
      logger: createLogger({ service: 'test-p1', level: 'silent' }),
      now: () => clock,
    });
    const p2 = new PresenceProjector({
      bus,
      store: store2,
      locationTopic: TOPIC_NAMES.LOCATION_UPDATES,
      presenceTopic: TOPIC_NAMES.PRESENCE_EVENTS,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      groupId: 'presence-projector',
      staleAfterMs: 30_000,
      sweepIntervalMs: 60_000,
      sweepLockTtlMs: 15_000,
      leaderId: 'projector-2',
      userTtlSec: 120,
      logger: createLogger({ service: 'test-p2', level: 'silent' }),
      now: () => clock,
    });

    await store1.upsertLocation(
      {
        userId: 'alice-sub',
        displayName: 'Alice Rider',
        lat: 23.0225,
        lng: 72.5714,
        accuracyM: 9,
        headingDeg: 180,
        speedMps: 3.5,
        occurredAt: BASE_NOW - 30,
        receivedAt: BASE_NOW,
        eventId: crypto.randomUUID(),
        source: 'gps',
      },
      120,
    );

    clock = BASE_NOW + 35_000;
    const [emitted1, emitted2] = await Promise.all([p1.sweepStale(), p2.sweepStale()]);
    expect(emitted1 + emitted2).toBe(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(1);
    expect(await redis.get(PRESENCE_KEYS.SWEEP_LOCK)).toMatch(/^projector-[12]$/);

    // Stopping the lock holder releases the Redis lock immediately so the other replica sweeps.
    const leader = emitted1 === 1 ? p1 : p2;
    const standby = emitted1 === 1 ? p2 : p1;
    await leader.stop();
    expect(await redis.get(PRESENCE_KEYS.SWEEP_LOCK)).toBeNull();

    await store2.upsertLocation(
      {
        userId: 'bob-sub',
        displayName: 'Bob Customer',
        lat: 23.03,
        lng: 72.58,
        accuracyM: 9,
        headingDeg: 90,
        speedMps: 2.0,
        occurredAt: clock - 30,
        receivedAt: clock,
        eventId: crypto.randomUUID(),
        source: 'gps',
      },
      120,
    );
    clock += 35_000;
    expect(await standby.sweepStale()).toBe(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.PRESENCE_EVENTS)).toHaveLength(2);
    await standby.stop();
  });
});
