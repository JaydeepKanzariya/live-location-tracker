import { TOPIC_NAMES, type LocationUpdatedEvent } from '@llt/contracts';
import { InMemoryEventBus, type BatchContext, type ConsumedMessage } from '@llt/kafka';
import { createHistoryWriterMetrics, createLogger, getTracer } from '@llt/observability';
import { installInMemorySpanCapture } from '@llt/observability/testing';
import { describe, expect, it, vi } from 'vitest';
import type { KeptPoint, WritePlan } from './planner.js';
import type { HistoryRepository, WriteBatchResult } from './repository.js';
import { HistoryWriter, computeBackoffMs, isPermanentDbError } from './writer.js';

const NOW = 1_800_000_000_000;

function validEvent(overrides: Partial<LocationUpdatedEvent> = {}): LocationUpdatedEvent {
  return {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: crypto.randomUUID(),
    occurredAt: NOW - 50,
    receivedAt: NOW,
    userId: 'alice-sub',
    displayName: 'Alice',
    position: { lat: 23.0225, lng: 72.5714, accuracyM: 10, headingDeg: null, speedMps: null },
    source: 'gps',
    ...overrides,
  };
}

const insertedIds = (plan: WritePlan): Set<string> =>
  new Set(plan.historyRows.map((r) => r.eventId));

class FakeRepo implements HistoryRepository {
  writes: WritePlan[] = [];
  /** When set, simulates the DB filtering rows (e.g. erased) so they are NOT actually inserted. */
  insertedOverride: Set<string> | undefined;
  failNext = 0;

  erasedAt = new Map<string, number>();
  lastKept = new Map<string, KeptPoint>();

  async getLastKeptForUsers(): Promise<Map<string, KeptPoint>> {
    return new Map(this.lastKept);
  }

  async getErasedAtForUsers(): Promise<Map<string, number>> {
    return new Map(this.erasedAt);
  }

  async writeBatch(plan: WritePlan): Promise<WriteBatchResult> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('connection refused');
    }
    this.writes.push(plan);
    return {
      historyInserted: plan.historyRows.length,
      latestUpserted: plan.latestRows.length,
      insertedEventIds: this.insertedOverride ?? insertedIds(plan),
    };
  }
}

describe('HistoryWriter (unit)', () => {
  it('commits Kafka offset ONLY after repo.writeBatch resolves', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const order: string[] = [];

    const repo: HistoryRepository = {
      getLastKeptForUsers: async () => new Map(),
      getErasedAtForUsers: async () => new Map(),
      writeBatch: async (plan) => {
        order.push('db-commit');
        return {
          historyInserted: plan.historyRows.length,
          latestUpserted: plan.latestRows.length,
          insertedEventIds: insertedIds(plan),
        };
      },
    };

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '7',
          key: 'alice-sub',
          value: JSON.stringify(validEvent()),
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async (offset) => {
        order.push(`kafka-commit:${offset}`);
      },
      pause: () => {},
      resume: () => {},
    });

    expect(order).toEqual(['db-commit', 'kafka-commit:7']);
  });

  it('routes poison messages to DLQ, does not crash, and persists valid messages in the same batch', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new FakeRepo();
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    await writer.start();

    await bus.publish({ topic: TOPIC_NAMES.LOCATION_UPDATES, key: 'bad', value: '{not-json' });
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'bad-schema',
      value: JSON.stringify({ schemaVersion: 1, type: 'location.updated', lat: 999 }),
    });
    const okRes = await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'alice-sub',
      value: JSON.stringify(validEvent()),
    });

    expect(writer.eventsInvalidTotal).toBe(2);
    expect(bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)).toHaveLength(2);
    expect(repo.writes).toHaveLength(1);
    expect(
      bus.getCommittedOffset('location-db-writer', TOPIC_NAMES.LOCATION_UPDATES, okRes.partition),
    ).toBe(okRes.offset);
  });

  it('pauses partition on transient DB failure, retries with backoff, resumes, and commits with identical plan', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new FakeRepo();
    repo.failNext = 2; // fail twice, succeed on 3rd attempt

    const paused = vi.fn();
    const resumed = vi.fn();
    const committed: string[] = [];
    const sleeps: number[] = [];

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
      baseBackoffMs: 100,
      maxBackoffMs: 2_000,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '12',
          key: 'alice-sub',
          value: JSON.stringify(validEvent()),
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: paused,
      resume: resumed,
    });

    expect(paused).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(writer.dbRetryCount).toBe(2);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!);
    expect(committed).toEqual(['12']);
    expect(repo.writes).toHaveLength(1);
  });

  it('[A2] after an erase, a nearby point within 30 s is stored because the stale downsampling state is dropped', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new FakeRepo();
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const msg = (offset: string, receivedAt: number): ConsumedMessage => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      offset,
      key: 'alice-sub',
      value: JSON.stringify(validEvent({ receivedAt })),
      headers: {},
      timestamp: String(receivedAt),
    });
    const batchOf = (messages: ConsumedMessage[]): BatchContext => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages,
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    await writer.handleBatch(batchOf([msg('1', NOW)]));
    expect(repo.writes).toHaveLength(1);
    expect(repo.writes[0]!.historyRows).toHaveLength(1);

    // DELETE /api/locations/history: erased_at (DB clock) is newer than the cached last-kept point.
    repo.erasedAt.set('alice-sub', NOW + 1_000);

    // Same position, 5 s later: without the fix it is downsampled against the pre-erase point.
    await writer.handleBatch(batchOf([msg('2', NOW + 5_000)]));
    expect(repo.writes).toHaveLength(2);
    expect(repo.writes[1]!.historyRows).toHaveLength(1);
  });

  it('[A2] user state advances only from rows actually inserted, not from rows the DB filtered out', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new FakeRepo();
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const msg = (offset: string, receivedAt: number): ConsumedMessage => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      offset,
      key: 'alice-sub',
      value: JSON.stringify(validEvent({ receivedAt })),
      headers: {},
      timestamp: String(receivedAt),
    });
    const batchOf = (messages: ConsumedMessage[]): BatchContext => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages,
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    // The planner keeps the point but the DB filters it (erased in the meantime): nothing inserted.
    repo.insertedOverride = new Set();
    await writer.handleBatch(batchOf([msg('1', NOW)]));
    repo.insertedOverride = undefined;

    await writer.handleBatch(batchOf([msg('2', NOW + 5_000)]));
    expect(repo.writes[1]!.historyRows).toHaveLength(1);
  });

  it('[A4] statement, lock and client query timeouts are transient: the writer pauses, backs off, retries and commits', async () => {
    expect(
      isPermanentDbError(Object.assign(new Error('canceling statement'), { code: '57014' })),
    ).toBe(false);
    expect(isPermanentDbError(Object.assign(new Error('lock timeout'), { code: '55P03' }))).toBe(
      false,
    );
    expect(isPermanentDbError(new Error('Query read timeout'))).toBe(false);

    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const timeouts = [
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
      new Error('Query read timeout'),
    ];
    let calls = 0;
    const repo: HistoryRepository = {
      getLastKeptForUsers: async () => new Map(),
      getErasedAtForUsers: async () => new Map(),
      writeBatch: async (plan) => {
        const failure = timeouts[calls];
        calls += 1;
        if (failure) throw failure;
        return {
          historyInserted: plan.historyRows.length,
          latestUpserted: plan.latestRows.length,
          insertedEventIds: insertedIds(plan),
        };
      },
    };
    const paused = vi.fn();
    const resumed = vi.fn();
    const committed: string[] = [];
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
      baseBackoffMs: 1,
      maxBackoffMs: 2,
      sleep: async () => {},
    });
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '5',
          key: 'alice-sub',
          value: JSON.stringify(validEvent()),
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: paused,
      resume: resumed,
    });
    expect(paused).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(writer.dbRetryCount).toBe(3);
    expect(committed).toEqual(['5']);
    expect(writer.eventsInvalidTotal).toBe(0);
  });

  it('[A5] a DLQ publish failure mid-chunk retries in place, so every poison record reaches the DLQ exactly once', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const realPublishDlq = bus.publishDlq.bind(bus);
    let dlqCalls = 0;
    vi.spyOn(bus, 'publishDlq').mockImplementation(async (record) => {
      dlqCalls += 1;
      if (dlqCalls === 3) throw new Error('kafka broker transiently unreachable');
      return realPublishDlq(record);
    });
    const repo = new FakeRepo();
    const committed: string[] = [];
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
      baseBackoffMs: 1,
      maxBackoffMs: 2,
      sleep: async () => {},
    });
    const poison = (offset: string, key: string): ConsumedMessage => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      offset,
      key,
      value: '{not-json',
      headers: {},
      timestamp: String(NOW),
    });

    // The writer must not throw: it retries the failed DLQ publish in place (no chunk redelivery).
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [poison('1', 'p1'), poison('2', 'p2'), poison('3', 'p3')],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: () => {},
      resume: () => {},
    });

    const dlqKeys = bus
      .getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)
      .map((r) => r.key)
      .sort();
    expect(dlqKeys).toEqual(['p1', 'p2', 'p3']);
    expect(writer.eventsInvalidTotal).toBe(3);
    expect(committed).toEqual(['3']);
  });

  it('[B1] sends poison records to the configured dlqTopic, not the hard-coded default', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const writer = new HistoryWriter({
      bus,
      repo: new FakeRepo(),
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      dlqTopic: 'custom.dlq',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '1',
          key: 'x',
          value: '{not-json',
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });
    expect(bus.getPublishedRecords('custom.dlq')).toHaveLength(1);
    expect(bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ)).toHaveLength(0);
  });

  it('computeBackoffMs grows exponentially and respects maxMs', () => {
    expect(computeBackoffMs(0, 100, 1_000, () => 1)).toBe(100);
    expect(computeBackoffMs(2, 100, 1_000, () => 1)).toBe(400);
    expect(computeBackoffMs(10, 100, 1_000, () => 1)).toBe(1_000);
  });

  it('bounds tracked users with an LRU cap and re-seeds evicted users from DB on their next event (B3)', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const seededCalls: string[][] = [];
    const repo: HistoryRepository = {
      getLastKeptForUsers: async (userIds) => {
        seededCalls.push([...userIds]);
        return new Map();
      },
      getErasedAtForUsers: async () => new Map(),
      writeBatch: async (plan) => ({
        historyInserted: plan.historyRows.length,
        latestUpserted: plan.latestRows.length,
        insertedEventIds: insertedIds(plan),
      }),
    };

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      maxTrackedUsers: 3,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    await writer.start();

    for (const userId of ['u1', 'u2', 'u3', 'u4']) {
      await bus.publish({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        key: userId,
        value: JSON.stringify(validEvent({ userId })),
      });
    }

    expect(writer.trackedUserCount).toBe(3);
    // u2 is still cached -> no DB seed call
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'u2',
      value: JSON.stringify(validEvent({ userId: 'u2', receivedAt: NOW + 3_000 })),
    });
    expect(seededCalls).toEqual([['u1'], ['u2'], ['u3'], ['u4']]);

    // u1 was evicted when u4 arrived -> next event from u1 re-seeds from DB!
    await bus.publish({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      key: 'u1',
      value: JSON.stringify(validEvent({ userId: 'u1', receivedAt: NOW + 6_000 })),
    });
    expect(seededCalls).toEqual([['u1'], ['u2'], ['u3'], ['u4'], ['u1']]);

    await writer.stop();
  });

  it('sends consumer heartbeats during long DB backoff waits and counts out-of-order skips (B4, B5)', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new FakeRepo();
    repo.failNext = 1;
    const heartbeat = vi.fn(async () => {});

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
      baseBackoffMs: 2_500,
      maxBackoffMs: 5_000,
      heartbeatIntervalMs: 1_000,
      random: () => 1, // exact 2,500 ms backoff -> 3 heartbeat steps (1000, 1000, 500)
      sleep: async () => {},
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '1',
          key: 'alice-sub',
          value: JSON.stringify(validEvent({ receivedAt: NOW + 10_000 })),
          headers: {},
          timestamp: String(NOW + 10_000),
        },
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '2',
          key: 'alice-sub',
          value: JSON.stringify(validEvent({ receivedAt: NOW + 2_000 })), // out-of-order
          headers: {},
          timestamp: String(NOW + 2_000),
        },
      ],
      commitOffset: async () => {},
      heartbeat,
      pause: () => {},
      resume: () => {},
    });

    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(writer.skippedOutOfOrderTotal).toBe(1);
  });

  it('isPermanentDbError distinguishes SQLSTATE class 21/22/23 from transient DB errors', () => {
    expect(isPermanentDbError(Object.assign(new Error('check'), { code: '23514' }))).toBe(true);
    expect(isPermanentDbError(Object.assign(new Error('fk'), { code: '23503' }))).toBe(true);
    expect(isPermanentDbError(Object.assign(new Error('range'), { code: '22003' }))).toBe(true);
    expect(isPermanentDbError(Object.assign(new Error('card'), { code: '21000' }))).toBe(true);
    expect(
      isPermanentDbError(
        new Error('wrapped', { cause: Object.assign(new Error('pg'), { code: '22P02' }) }),
      ),
    ).toBe(true);

    expect(isPermanentDbError(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBe(false);
    expect(isPermanentDbError(Object.assign(new Error('serialization'), { code: '40001' }))).toBe(
      false,
    );
    expect(isPermanentDbError(Object.assign(new Error('shutdown'), { code: '57P01' }))).toBe(false);
    expect(isPermanentDbError(Object.assign(new Error('conn'), { code: '08006' }))).toBe(false);
    expect(isPermanentDbError(Object.assign(new Error('socket'), { code: 'ECONNREFUSED' }))).toBe(
      false,
    );
    expect(isPermanentDbError(new Error('plain error'))).toBe(false);
  });

  it('routes permanent SQLSTATE class-23 DB errors to DLQ, advances offset, and continues processing', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const persistedUsers: string[] = [];

    const repo: HistoryRepository = {
      getLastKeptForUsers: async () => new Map(),
      getErasedAtForUsers: async () => new Map(),
      writeBatch: async (plan) => {
        if (plan.historyRows.some((r) => r.userId === 'bad-constraint-user')) {
          throw Object.assign(new Error('new row violates check constraint "chk_lat"'), {
            code: '23514',
          });
        }
        for (const r of plan.historyRows) persistedUsers.push(r.userId);
        return {
          historyInserted: plan.historyRows.length,
          latestUpserted: plan.latestRows.length,
          insertedEventIds: insertedIds(plan),
        };
      },
    };

    const paused = vi.fn();
    const resumed = vi.fn();
    const committed: string[] = [];

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '41',
          key: 'bad-constraint-user',
          value: JSON.stringify(validEvent({ userId: 'bad-constraint-user' })),
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: paused,
      resume: resumed,
    });

    expect(writer.dbRetryCount).toBe(0);
    expect(paused).not.toHaveBeenCalled();
    expect(writer.eventsInvalidTotal).toBe(1);
    const dlqRecords = bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ);
    expect(dlqRecords).toHaveLength(1);
    expect(dlqRecords[0]?.headers?.['x-error']).toContain('23514');
    expect(committed).toEqual(['41']);

    // Subsequent batch on the same partition proceeds cleanly without stalling.
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '42',
          key: 'alice-sub',
          value: JSON.stringify(validEvent({ userId: 'alice-sub', receivedAt: NOW + 5_000 })),
          headers: {},
          timestamp: String(NOW + 5_000),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: paused,
      resume: resumed,
    });

    expect(persistedUsers).toEqual(['alice-sub']);
    expect(committed).toEqual(['41', '42']);
  });

  it('isolates a single bad row in a multi-record batch on class-23 error while persisting healthy rows', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const persistedUsers: string[] = [];

    const repo: HistoryRepository = {
      getLastKeptForUsers: async () => new Map(),
      getErasedAtForUsers: async () => new Map(),
      writeBatch: async (plan) => {
        if (plan.historyRows.some((r) => r.userId === 'poison-row')) {
          throw Object.assign(new Error('insert or update violates foreign key constraint'), {
            code: '23503',
          });
        }
        for (const r of plan.historyRows) persistedUsers.push(r.userId);
        return {
          historyInserted: plan.historyRows.length,
          latestUpserted: plan.latestRows.length,
          insertedEventIds: insertedIds(plan),
        };
      },
    };

    const committed: string[] = [];
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '10',
          key: 'u-good-1',
          value: JSON.stringify(validEvent({ userId: 'u-good-1' })),
          headers: {},
          timestamp: String(NOW),
        },
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '11',
          key: 'poison-row',
          value: JSON.stringify(validEvent({ userId: 'poison-row' })),
          headers: {},
          timestamp: String(NOW),
        },
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          offset: '12',
          key: 'u-good-2',
          value: JSON.stringify(validEvent({ userId: 'u-good-2' })),
          headers: {},
          timestamp: String(NOW),
        },
      ],
      commitOffset: async (o) => {
        committed.push(o);
      },
      pause: () => {},
      resume: () => {},
    });

    expect(persistedUsers).toEqual(['u-good-1', 'u-good-2']);
    expect(writer.rowsInsertedTotal).toBe(2);
    expect(writer.eventsInvalidTotal).toBe(1);
    const dlqRecords = bus.getPublishedRecords(TOPIC_NAMES.LOCATION_UPDATES_DLQ);
    expect(dlqRecords).toHaveLength(1);
    expect(dlqRecords[0]?.key).toBe('poison-row');
    expect(dlqRecords[0]?.headers?.['x-error']).toContain('23503');
    expect(committed).toEqual(['12']);
  });

  it('[#9] evicts cached userState for revoked partitions on rebalance while preserving retained partitions', async () => {
    const bus = new InMemoryEventBus(2);
    await bus.connect();
    const repo = new FakeRepo();
    const seedSpy = vi.spyOn(repo, 'getLastKeptForUsers');

    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    await writer.start();

    const makeBatch = (partition: number, userId: string, offset: string, receivedAt: number) => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition,
      messages: [
        {
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition,
          offset,
          key: userId,
          value: JSON.stringify(validEvent({ userId, receivedAt, occurredAt: receivedAt - 10 })),
          headers: {},
          timestamp: String(receivedAt),
        },
      ],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    // Populate cache for user-p0 on partition 0 and user-p1 on partition 1.
    await writer.handleBatch(makeBatch(0, 'user-p0', '0', NOW));
    await writer.handleBatch(makeBatch(1, 'user-p1', '0', NOW));
    expect(writer.trackedUserCount).toBe(2);
    expect(seedSpy).toHaveBeenCalledTimes(2);

    // Rebalance revokes partition 0 only.
    await bus.triggerPartitionsRevoked('location-db-writer', [
      { topic: TOPIC_NAMES.LOCATION_UPDATES, partition: 0 },
    ]);
    expect(writer.trackedUserCount).toBe(1);

    // user-p1 (still owned on partition 1) stays cached: zero extra DB lookup.
    await writer.handleBatch(makeBatch(1, 'user-p1', '1', NOW + 5_000));
    expect(seedSpy).toHaveBeenCalledTimes(2);

    // When partition 0 returns, user-p0 is re-seeded from DB rather than using stale pre-rebalance state.
    repo.lastKept.set('user-p0', {
      eventId: crypto.randomUUID(),
      lat: 23.0225,
      lng: 72.5714,
      receivedAt: NOW + 10_000,
    });
    await writer.handleBatch(makeBatch(0, 'user-p0', '1', NOW + 15_000));
    expect(seedSpy).toHaveBeenCalledTimes(3);
    expect(seedSpy).toHaveBeenLastCalledWith(['user-p0']);

    await writer.stop();
  });

  it('[§5.6] batch consumer attaches span links to producer spans, records db.insert + metrics, and never logs lat/lng/raw sub in spans', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const bus = new InMemoryEventBus(1);
      await bus.connect();
      const repo = new FakeRepo();
      const metrics = createHistoryWriterMetrics('history-writer-test');
      const writer = new HistoryWriter({
        bus,
        repo,
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        groupId: 'location-db-writer',
        batchMaxSize: 500,
        downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
        logger: createLogger({ service: 'test', level: 'silent' }),
        metrics,
      });
      await writer.start();

      const rawSub = 'raw-hw-oidc-sub-alice';
      const tracer = getTracer('producer-test');
      let producerSpanId = '';
      await tracer.startActiveSpan('kafka.produce', async (span) => {
        producerSpanId = span.spanContext().spanId;
        await bus.publish({
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          key: rawSub,
          value: JSON.stringify(
            validEvent({
              userId: rawSub,
              position: {
                lat: 23.022599,
                lng: 72.571488,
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
      const dbSpan = spans.find((s) => s.name === 'db.insert');
      expect(consumeSpan).toBeDefined();
      expect(dbSpan).toBeDefined();
      expect(consumeSpan!.links.some((l) => l.context.spanId === producerSpanId)).toBe(true);

      for (const span of spans) {
        for (const [k, v] of Object.entries(span.attributes)) {
          expect(k.toLowerCase()).not.toContain('lat');
          expect(k.toLowerCase()).not.toContain('lng');
          expect(String(v)).not.toContain(rawSub);
          expect(String(v)).not.toContain('23.022599');
          expect(String(v)).not.toContain('72.571488');
        }
      }

      const prom = await metrics.registry.metrics();
      expect(prom).toContain('db_rows_inserted_total{service="history-writer-test"} 1');
      expect(prom).toContain(
        'events_consumed_total{group="location-db-writer",service="history-writer-test"} 1',
      );
      await writer.stop();
    } finally {
      await capture.restore();
    }
  });
});
