import { LocationUpdatedEventSchema } from '@llt/contracts';
import type { BatchContext, ConsumedMessage, ConsumerHandle, EventBus } from '@llt/kafka';
import {
  extractSpanLinks,
  getTracer,
  SpanKind,
  SpanStatusCode,
  type HistoryWriterMetrics,
} from '@llt/observability';
import type { Logger } from 'pino';
import {
  planBatchWrites,
  type DownsampleOptions,
  type KeptPoint,
  type ValidatedBatchItem,
  type WritePlan,
} from './planner.js';
import type { HistoryRepository, WriteBatchResult } from './repository.js';

const DEFAULT_MAX_TRACKED_USERS = 100_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_000;
const getHistoryWriterTracer = () => getTracer('@llt/history-writer');

/**
 * Bounded LRU map using JS Map insertion order (oldest entry first).
 * Keeps per-user downsampling state bounded in memory; an evicted user is transparently
 * re-seeded from `location_history` if they ever emit again.
 */
export class BoundedLruMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxEntries: number) {
    if (maxEntries < 1) throw new Error('maxEntries must be >= 1');
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  delete(key: K): void {
    this.map.delete(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, value);
  }

  deleteWhere(predicate: (value: V, key: K) => boolean): number {
    let removed = 0;
    for (const [key, value] of this.map) {
      if (predicate(value, key)) {
        this.map.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

export interface HistoryWriterOptions {
  bus: EventBus;
  repo: HistoryRepository;
  topic: string;
  /** Shared consumer group (`location-db-writer`) so partitions split across writer replicas. */
  groupId: string;
  batchMaxSize: number;
  downsample: DownsampleOptions;
  logger: Logger;
  metrics?: HistoryWriterMetrics;
  /** DLQ topic for poison records (KAFKA_DLQ_TOPIC); defaults to the bus default when unset. */
  dlqTopic?: string;
  /** Cap on cached per-user downsampling entries in memory (default 100,000). */
  maxTrackedUsers?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** How often `batch.heartbeat()` is called while sleeping during a DB outage (default 3,000 ms). */
  heartbeatIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /**
   * @internal Test-only fault-injection hook (never set in production). Invoked AFTER the DB
   * transaction commits and BEFORE `batch.commitOffset(...)` to deterministically test crash-replay.
   */
  onAfterDbCommitBeforeOffsetCommit?: () => Promise<void> | void;
}

function extractSqlState(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return code;
  }
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && /^[0-9A-Z]{5}$/.test(causeCode)) {
      return causeCode;
    }
  }
  return undefined;
}

/**
 * Returns true for PostgreSQL errors whose failure is deterministic for the row payload:
 * - Class `21`: Cardinality Violation
 * - Class `22`: Data Exception (out-of-range, invalid syntax/encoding, NUL byte)
 * - Class `23`: Integrity Constraint Violation (check, not-null, FK, unique)
 *
 * Connection errors (`ECONNREFUSED`, class `08`), serialization/deadlocks (`40001`, `40P01`),
 * resource exhaustion (`53*`), lock timeouts (`55*`), and shutdowns (`57*`) return `false`
 * so the writer pauses the partition and retries with backoff.
 */
export function isPermanentDbError(err: unknown): boolean {
  const sqlState = extractSqlState(err);
  if (!sqlState) return false;
  const sqlClass = sqlState.slice(0, 2);
  return sqlClass === '21' || sqlClass === '22' || sqlClass === '23';
}

function formatPermanentDbError(err: unknown): string {
  const sqlState = extractSqlState(err);
  const message = err instanceof Error ? err.message : String(err);
  return sqlState
    ? `permanent db error (${sqlState}): ${message}`
    : `permanent db error: ${message}`;
}

interface ValidatedRecord {
  item: ValidatedBatchItem;
  message: ConsumedMessage;
}

export function computeBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 20));
  // Full-ish jitter in [0.5 * exp, 1.0 * exp] prevents synchronized retry storms across replicas.
  const jitter = 0.5 + random() * 0.5;
  return Math.max(1, Math.floor(exp * jitter));
}

async function sleepWithHeartbeat(
  totalMs: number,
  sleepFn: (ms: number) => Promise<void>,
  heartbeatIntervalMs: number,
  heartbeat?: () => Promise<void>,
  isStopped?: () => boolean,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0 && !isStopped?.()) {
    const step = Math.min(remaining, heartbeatIntervalMs);
    await sleepFn(step);
    remaining -= step;
    if (heartbeat && !isStopped?.()) {
      await heartbeat().catch(() => undefined);
    }
  }
}

function chunkMessages(messages: readonly ConsumedMessage[], size: number): ConsumedMessage[][] {
  const out: ConsumedMessage[][] = [];
  for (let i = 0; i < messages.length; i += size) {
    out.push(messages.slice(i, i + size));
  }
  return out;
}

/**
 * Durable Kafka -> TimescaleDB batch consumer (`location-db-writer`).
 *
 * Reliability guarantees (docs/BUILD-PROMPT.md Rules 3-5):
 * - Validates every message with `@llt/contracts`; poison records go to DLQ without crashing.
 * - Downsamples per user (10 m / 30 s); bounded LRU `userState` advances ONLY after DB COMMIT.
 * - Commits Kafka offsets ONLY after the Postgres transaction commits.
 * - On transient DB failures: pauses the partition, sends group heartbeats during exponential
 *   backoff + jitter so consumer membership stays alive across 60 s+ outages on both Confluent
 *   and KafkaJS drivers, and resumes once healthy.
 */
interface CachedUserState {
  partition: number;
  kept: KeptPoint | null;
}

export class HistoryWriter {
  /** `kept: null` = checked DB, user had no stored rows yet; `KeptPoint` = latest kept history row. */
  private readonly userState: BoundedLruMap<string, CachedUserState>;
  private consumer: ConsumerHandle | undefined;
  private stopped = false;

  /** Counters exposed for tests and observability (docs/plan/09). */
  eventsConsumedTotal = 0;
  eventsInvalidTotal = 0;
  rowsInsertedTotal = 0;
  downsampledTotal = 0;
  skippedOutOfOrderTotal = 0;
  dbRetryCount = 0;

  constructor(private readonly options: HistoryWriterOptions) {
    this.userState = new BoundedLruMap(options.maxTrackedUsers ?? DEFAULT_MAX_TRACKED_USERS);
  }

  get trackedUserCount(): number {
    return this.userState.size;
  }

  /**
   * Evicts cached per-user downsampling state for partitions revoked during a Kafka rebalance (#9),
   * so returning partitions always re-seed from TimescaleDB rather than reusing stale pre-rebalance state.
   */
  evictPartitions(partitions: ReadonlyArray<number>): number {
    if (partitions.length === 0) return 0;
    const revoked = new Set(partitions);
    return this.userState.deleteWhere((state) => revoked.has(state.partition));
  }

  async start(): Promise<void> {
    this.stopped = false;
    const { bus, groupId, topic, logger } = this.options;
    this.consumer = await bus.subscribeBatch(
      {
        groupId,
        topics: [topic],
        fromBeginning: true, // replay retained events when a brand-new writer group starts
        autoCommit: false, // manual commit strictly AFTER Postgres COMMIT
        onPartitionsRevoked: (revoked) => {
          const partitions = revoked.filter((tp) => tp.topic === topic).map((tp) => tp.partition);
          const evicted = this.evictPartitions(partitions);
          if (partitions.length > 0) {
            logger.info({ partitions, evicted }, 'evicted userState for revoked partitions');
          }
        },
      },
      async (batch) => this.handleBatch(batch),
    );
    logger.info({ groupId, topic }, 'history-writer consuming');
  }

  /** Exposed for deterministic unit/integration testing as well as `subscribeBatch`. */
  async handleBatch(batch: BatchContext): Promise<void> {
    if (this.stopped || batch.messages.length === 0) return;

    for (const chunk of chunkMessages(batch.messages, this.options.batchMaxSize)) {
      if (this.stopped) return;
      await this.processChunk(batch, chunk);
    }
  }

  private async processChunk(
    batch: BatchContext,
    messages: readonly ConsumedMessage[],
  ): Promise<void> {
    const links = extractSpanLinks(messages);
    return getHistoryWriterTracer().startActiveSpan(
      'kafka.consume',
      {
        kind: SpanKind.CONSUMER,
        links,
        attributes: {
          'messaging.system': 'kafka',
          'messaging.destination.name': batch.topic,
          'messaging.operation.type': 'receive',
          'messaging.consumer.group.name': this.options.groupId,
          'messaging.destination.partition.id': String(batch.partition),
          'messaging.batch.message_count': messages.length,
        },
      },
      async (batchSpan) => {
        try {
          await this.processChunkInner(batch, messages);
        } catch (err) {
          batchSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        } finally {
          batchSpan.end();
        }
      },
    );
  }

  private async processChunkInner(
    batch: BatchContext,
    messages: readonly ConsumedMessage[],
  ): Promise<void> {
    const { logger, metrics, groupId } = this.options;
    const validRecords: ValidatedRecord[] = [];

    for (const msg of messages) {
      this.eventsConsumedTotal += 1;
      metrics?.eventsConsumedTotal.inc({ group: groupId });
      if (msg.value === null) continue; // tombstone: nothing to persist

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(msg.value);
      } catch (err) {
        metrics?.eventsInvalidTotal.inc({ reason: 'invalid_json' });
        await this.sendToDlq(batch, msg, err instanceof Error ? err.message : 'invalid JSON');
        continue;
      }

      const validated = LocationUpdatedEventSchema.safeParse(parsedJson);
      if (!validated.success) {
        metrics?.eventsInvalidTotal.inc({ reason: 'schema_invalid' });
        await this.sendToDlq(batch, msg, validated.error.message);
        continue;
      }

      validRecords.push({
        item: {
          event: validated.data,
          partition: msg.partition,
          offset: msg.offset,
        },
        message: msg,
      });
    }

    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;

    if (validRecords.length === 0) {
      // Every message in this chunk was a tombstone or routed to the DLQ; advance offset so
      // poison records never block the partition.
      await batch.commitOffset(lastMessage.offset);
      return;
    }

    const validItems = validRecords.map((r) => r.item);
    let paused = false;
    let attempt = 0;
    const baseBackoffMs = this.options.baseBackoffMs ?? 250;
    const maxBackoffMs = this.options.maxBackoffMs ?? 15_000;
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    let committedPlan: WritePlan | undefined;
    let writeResult: WriteBatchResult | undefined;

    while (!this.stopped) {
      try {
        const lastKeptView = await this.loadLastKeptForBatch(validItems, batch.partition);
        const plan = planBatchWrites(validItems, lastKeptView, this.options.downsample);
        const result = await this.writeBatchTraced(plan);

        if (paused) {
          batch.resume();
          paused = false;
          logger.info(
            { partition: batch.partition, attempts: attempt },
            'db recovered; partition resumed',
          );
        }

        committedPlan = plan;
        writeResult = result;
        break;
      } catch (err) {
        if (this.stopped) return;

        if (isPermanentDbError(err)) {
          if (paused) {
            batch.resume();
            paused = false;
          }
          await this.handlePermanentChunkError(batch, validRecords, lastMessage, err);
          return;
        }

        if (!paused) {
          batch.pause();
          paused = true;
        }
        this.dbRetryCount += 1;
        const delayMs = computeBackoffMs(attempt, baseBackoffMs, maxBackoffMs, this.options.random);
        attempt += 1;
        logger.warn(
          {
            partition: batch.partition,
            attempt,
            delayMs,
            err: err instanceof Error ? err.message : String(err),
          },
          'db write failed; partition paused, retrying with backoff',
        );
        await sleepWithHeartbeat(
          delayMs,
          sleep,
          heartbeatIntervalMs,
          batch.heartbeat,
          () => this.stopped,
        );
      } finally {
        if (this.stopped && paused) {
          batch.resume();
        }
      }
    }

    if (!committedPlan || !writeResult) return;

    // Advance per-user downsampling state ONLY after the DB transaction committed, and only from
    // rows that were actually inserted (rows filtered by an erasure marker must not become state).
    this.advanceUserState(committedPlan, writeResult, batch.partition);
    this.rowsInsertedTotal += writeResult.historyInserted;
    this.downsampledTotal += committedPlan.skippedDownsampled;
    this.skippedOutOfOrderTotal += committedPlan.skippedOutOfOrder;
    metrics?.dbRowsInsertedTotal.inc(writeResult.historyInserted);
    metrics?.historyDownsampledTotal.inc(committedPlan.skippedDownsampled);

    // Test-only fault-injection hook (unused in production; see history-writer.integration.test.ts).
    if (this.options.onAfterDbCommitBeforeOffsetCommit) {
      await this.options.onAfterDbCommitBeforeOffsetCommit();
    }

    // Non-negotiable rule #3: commit Kafka offsets strictly AFTER the DB transaction commits.
    // Kept outside the DB retry loop so a Kafka rebalance error returns to the consumer runner.
    await batch.heartbeat?.().catch(() => undefined);
    await batch.commitOffset(lastMessage.offset);
    logger.debug(
      {
        partition: batch.partition,
        lastOffset: lastMessage.offset,
        received: messages.length,
        inserted: writeResult.historyInserted,
        downsampled: committedPlan.skippedDownsampled,
        skippedOutOfOrder: committedPlan.skippedOutOfOrder,
        latestUpserted: writeResult.latestUpserted,
      },
      'history batch committed',
    );
  }

  /**
   * Isolates permanent SQLSTATE class 21/22/23 failures so a bad row cannot block the partition
   * forever, while still persisting healthy rows in a multi-record chunk.
   */
  private async handlePermanentChunkError(
    batch: BatchContext,
    validRecords: readonly ValidatedRecord[],
    lastMessage: ConsumedMessage,
    batchErr: unknown,
  ): Promise<void> {
    const soleRecord = validRecords.length === 1 ? validRecords[0] : undefined;
    if (soleRecord) {
      await this.sendToDlq(batch, soleRecord.message, formatPermanentDbError(batchErr));
      await batch.heartbeat?.().catch(() => undefined);
      await batch.commitOffset(lastMessage.offset);
      return;
    }

    const { logger } = this.options;
    const baseBackoffMs = this.options.baseBackoffMs ?? 250;
    const maxBackoffMs = this.options.maxBackoffMs ?? 15_000;
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    let paused = false;
    let anyDbWriteCommitted = false;

    try {
      for (const record of validRecords) {
        if (this.stopped) return;
        let attempt = 0;

        while (!this.stopped) {
          try {
            const singleItems = [record.item];
            const lastKeptView = await this.loadLastKeptForBatch(singleItems, batch.partition);
            const plan = planBatchWrites(singleItems, lastKeptView, this.options.downsample);
            const result = await this.writeBatchTraced(plan);

            if (paused) {
              batch.resume();
              paused = false;
            }

            this.advanceUserState(plan, result, batch.partition);
            this.rowsInsertedTotal += result.historyInserted;
            this.downsampledTotal += plan.skippedDownsampled;
            this.skippedOutOfOrderTotal += plan.skippedOutOfOrder;
            this.options.metrics?.dbRowsInsertedTotal.inc(result.historyInserted);
            this.options.metrics?.historyDownsampledTotal.inc(plan.skippedDownsampled);
            if (plan.historyRows.length > 0 || plan.latestRows.length > 0) {
              anyDbWriteCommitted = true;
            }
            break;
          } catch (itemErr) {
            if (this.stopped) return;
            if (isPermanentDbError(itemErr)) {
              if (paused) {
                batch.resume();
                paused = false;
              }
              await this.sendToDlq(batch, record.message, formatPermanentDbError(itemErr));
              break;
            }

            if (!paused) {
              batch.pause();
              paused = true;
            }
            this.dbRetryCount += 1;
            const delayMs = computeBackoffMs(
              attempt,
              baseBackoffMs,
              maxBackoffMs,
              this.options.random,
            );
            attempt += 1;
            logger.warn(
              {
                partition: batch.partition,
                attempt,
                delayMs,
                err: itemErr instanceof Error ? itemErr.message : String(itemErr),
              },
              'transient db error during permanent-error row isolation; retrying',
            );
            await sleepWithHeartbeat(
              delayMs,
              sleep,
              heartbeatIntervalMs,
              batch.heartbeat,
              () => this.stopped,
            );
          }
        }
      }
    } finally {
      if (paused) {
        batch.resume();
      }
    }

    if (this.stopped) return;

    // Test-only fault-injection hook (unused in production; see history-writer.integration.test.ts).
    if (anyDbWriteCommitted && this.options.onAfterDbCommitBeforeOffsetCommit) {
      await this.options.onAfterDbCommitBeforeOffsetCommit();
    }

    await batch.heartbeat?.().catch(() => undefined);
    await batch.commitOffset(lastMessage.offset);
  }

  /**
   * Drops cached downsampling state for users whose `users.erased_at` is at or after the cached
   * last-kept point (right-to-erasure), so the first post-erase updates are not downsampled
   * against a point that no longer exists. Dropped users are re-seeded from the DB below.
   */
  private async dropErasedState(userIds: readonly string[]): Promise<void> {
    const erasedAt = await this.options.repo.getErasedAtForUsers(userIds);
    for (const [userId, erasedAtMs] of erasedAt) {
      const state = this.userState.get(userId);
      if (state?.kept && state.kept.receivedAt <= erasedAtMs) {
        this.userState.delete(userId);
      }
    }
  }

  /**
   * Advances per-user state from rows the DB actually inserted. A kept point that the DB did not
   * insert (filtered by an erasure marker, or already present) is not trusted as state: the user's
   * state is dropped and re-seeded from `location_history` on their next event.
   */
  private advanceUserState(plan: WritePlan, result: WriteBatchResult, partition: number): void {
    for (const [userId, kept] of plan.keptUpdates) {
      if (result.insertedEventIds.has(kept.eventId)) {
        this.userState.set(userId, { partition, kept });
      } else {
        this.userState.delete(userId);
      }
    }
  }

  private async loadLastKeptForBatch(
    items: readonly ValidatedBatchItem[],
    partition: number,
  ): Promise<Map<string, KeptPoint>> {
    const batchUserIds = [...new Set(items.map((i) => i.event.userId))];
    await this.dropErasedState(batchUserIds);
    const unknown: string[] = [];
    for (const userId of batchUserIds) {
      if (!this.userState.has(userId)) {
        unknown.push(userId);
      }
    }

    if (unknown.length > 0) {
      const fromDb = await this.options.repo.getLastKeptForUsers(unknown);
      for (const userId of unknown) {
        this.userState.set(userId, { partition, kept: fromDb.get(userId) ?? null });
      }
    }

    const view = new Map<string, KeptPoint>();
    for (const userId of batchUserIds) {
      const state = this.userState.get(userId);
      if (state?.kept) view.set(userId, state.kept);
    }
    return view;
  }

  /**
   * Publishes one poison record to the DLQ, retrying a failed publish IN PLACE with backoff and
   * heartbeats. Throwing instead would redeliver the whole chunk and re-send every earlier poison
   * record to the DLQ (duplicates).
   */
  private async sendToDlq(
    batch: BatchContext,
    msg: ConsumedMessage,
    errorMessage: string,
  ): Promise<void> {
    const baseBackoffMs = this.options.baseBackoffMs ?? 250;
    const maxBackoffMs = this.options.maxBackoffMs ?? 15_000;
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    let attempt = 0;

    for (;;) {
      try {
        await this.options.bus.publishDlq({
          sourceTopic: msg.topic,
          sourcePartition: msg.partition,
          sourceOffset: msg.offset,
          key: msg.key,
          rawValue: msg.value,
          errorMessage,
          headers: msg.headers,
          ...(this.options.dlqTopic ? { dlqTopic: this.options.dlqTopic } : {}),
        });
        break;
      } catch (err) {
        if (this.stopped) throw err;
        const delayMs = computeBackoffMs(attempt, baseBackoffMs, maxBackoffMs, this.options.random);
        attempt += 1;
        this.options.logger.warn(
          {
            partition: msg.partition,
            offset: msg.offset,
            attempt,
            delayMs,
            err: err instanceof Error ? err.message : String(err),
          },
          'DLQ publish failed; retrying in place',
        );
        await sleepWithHeartbeat(
          delayMs,
          sleep,
          heartbeatIntervalMs,
          batch.heartbeat,
          () => this.stopped,
        );
      }
    }

    this.eventsInvalidTotal += 1;
    this.options.metrics?.dlqRecordsTotal.inc({ group: this.options.groupId });
    this.options.logger.warn(
      { topic: msg.topic, partition: msg.partition, offset: msg.offset, reason: errorMessage },
      'poison location record routed to DLQ',
    );
  }

  private async writeBatchTraced(plan: WritePlan): Promise<WriteBatchResult> {
    return getHistoryWriterTracer().startActiveSpan(
      'db.insert',
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'db.system.name': 'postgresql',
          'db.operation.name': 'INSERT',
          'db.collection.name': 'location_history',
          'db.batch.size': plan.historyRows.length,
        },
      },
      async (span) => {
        const startMs = performance.now();
        try {
          return await this.options.repo.writeBatch(plan);
        } catch (err) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        } finally {
          this.options.metrics?.dbBatchDurationSeconds.observe(
            (performance.now() - startMs) / 1_000,
          );
          span.end();
        }
      },
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.consumer?.stop();
  }
}

/** @internal Test-only error thrown by `onAfterDbCommitBeforeOffsetCommit` in replay tests. */
export class SimulatedCrashError extends Error {
  constructor(message = 'simulated crash before offset commit') {
    super(message);
    this.name = 'SimulatedCrashError';
  }
}
