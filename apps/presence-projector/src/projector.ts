import {
  KAFKA_HEADERS,
  LocationUpdatedEventSchema,
  PresenceEventSchema,
  PresenceStaleEventSchema,
  UserLastLocationSchema,
  type LocationUpdatedEvent,
  type PresenceEntry,
  type UserLastLocation,
} from '@llt/contracts';
import type { BatchContext, ConsumedMessage, ConsumerHandle, EventBus } from '@llt/kafka';
import {
  extractSpanLinks,
  getTracer,
  SpanKind,
  SpanStatusCode,
  type PresenceProjectorMetrics,
} from '@llt/observability';
import type { Logger } from 'pino';
import type { PresenceProjectionStore } from './presence-store.js';

export interface PresenceProjectorOptions {
  bus: EventBus;
  store: PresenceProjectionStore;
  locationTopic: string;
  presenceTopic: string;
  lastLocationTopic: string;
  /** Shared consumer group (`presence-projector`) so partitions split across replicas. */
  groupId: string;
  /** DLQ topic for poison records (`KAFKA_DLQ_TOPIC`); defaults to the bus default when unset. */
  dlqTopic?: string;
  staleAfterMs: number;
  sweepIntervalMs: number;
  /** Leader lease TTL (ms) for multi-replica stale sweeps (#8). */
  sweepLockTtlMs?: number;
  /** Stable/unique replica identifier for the stale-sweep leader lock (#8). */
  leaderId?: string;
  userTtlSec: number;
  logger: Logger;
  metrics?: PresenceProjectorMetrics;
  now?: () => number;
  newId?: () => string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const getProjectorTracer = () => getTracer('@llt/presence-projector');

function toPresenceEntry(event: LocationUpdatedEvent, msg: ConsumedMessage): PresenceEntry {
  return {
    userId: event.userId,
    displayName: event.displayName,
    lat: event.position.lat,
    lng: event.position.lng,
    accuracyM: event.position.accuracyM,
    headingDeg: event.position.headingDeg,
    speedMps: event.position.speedMps,
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    eventId: event.eventId,
    source: event.source,
    partition: msg.partition,
    offset: msg.offset,
  };
}

function toUserLastLocation(event: LocationUpdatedEvent): UserLastLocation {
  return UserLastLocationSchema.parse({
    schemaVersion: 1,
    userId: event.userId,
    displayName: event.displayName,
    position: event.position,
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    eventId: event.eventId,
    source: event.source,
  });
}

/**
 * Maintains the cluster-wide Redis live presence view (`presence:geo`, `presence:user:<sub>`,
 * `presence:lastseen`), writes the compacted `user-last-location` topic, and runs the 5 s
 * stale sweep producing `presence.stale` to `presence-events`.
 */
export class PresenceProjector {
  private consumer: ConsumerHandle | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private inFlightSweep: Promise<number> | null = null;
  private stopped = false;
  private readonly leaderId: string;
  private readonly sweepLockTtlMs: number;

  eventsConsumedTotal = 0;
  eventsInvalidTotal = 0;
  skippedStaleBacklog = 0;
  skippedOutOfOrder = 0;
  staleUsersEmitted = 0;

  constructor(private readonly options: PresenceProjectorOptions) {
    this.leaderId = options.leaderId ?? crypto.randomUUID();
    this.sweepLockTtlMs = options.sweepLockTtlMs ?? Math.max(options.sweepIntervalMs * 3, 15_000);
  }

  async start(): Promise<void> {
    this.stopped = false;
    const { bus, groupId, locationTopic, presenceTopic, sweepIntervalMs, logger } = this.options;
    this.consumer = await bus.subscribeBatch(
      {
        groupId,
        topics: [locationTopic, presenceTopic],
        fromBeginning: false,
        autoCommit: false, // manual commit strictly AFTER Redis + compacted-topic writes succeed
      },
      async (batch) => this.handleBatch(batch),
    );

    this.sweepTimer = setInterval(() => {
      void this.sweepStale();
    }, sweepIntervalMs);
    this.sweepTimer.unref();
    logger.info({ groupId, locationTopic, presenceTopic }, 'presence-projector started');
  }

  async handleBatch(batch: BatchContext): Promise<void> {
    if (this.stopped || batch.messages.length === 0) return;

    const links = extractSpanLinks(batch.messages);
    return getProjectorTracer().startActiveSpan(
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
          'messaging.batch.message_count': batch.messages.length,
        },
      },
      async (batchSpan) => {
        try {
          await this.handleBatchInner(batch);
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

  private async handleBatchInner(batch: BatchContext): Promise<void> {
    const lastMessage = batch.messages[batch.messages.length - 1];
    if (!lastMessage) return;

    let paused = false;
    let attempt = 0;
    let nextIndex = 0;
    const baseBackoffMs = this.options.baseBackoffMs ?? 200;
    const maxBackoffMs = this.options.maxBackoffMs ?? 10_000;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    while (!this.stopped) {
      try {
        // Resume from `nextIndex` on retry so previously processed/DLQ'd records are not duplicated.
        for (; nextIndex < batch.messages.length; nextIndex += 1) {
          const msg = batch.messages[nextIndex];
          if (msg) await this.processMessage(msg);
        }
        if (paused) {
          batch.resume();
          paused = false;
        }
        break;
      } catch (err) {
        if (this.stopped) return;
        if (!paused) {
          batch.pause();
          paused = true;
        }
        const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempt, 16));
        attempt += 1;
        this.options.logger.warn(
          {
            topic: batch.topic,
            partition: batch.partition,
            attempt,
            delayMs,
            err: err instanceof Error ? err.message : String(err),
          },
          'presence-projector sink error; partition paused, retrying',
        );
        let remaining = delayMs;
        while (remaining > 0 && !this.stopped) {
          const step = Math.min(remaining, 3_000);
          await sleep(step);
          remaining -= step;
          if (!this.stopped) await batch.heartbeat?.().catch(() => undefined);
        }
      } finally {
        if (this.stopped && paused) {
          batch.resume();
        }
      }
    }

    if (this.stopped) return;
    // Manual offset commit strictly AFTER all Redis and compacted-topic writes succeed.
    await batch.heartbeat?.().catch(() => undefined);
    await batch.commitOffset(lastMessage.offset);
  }

  private async processMessage(msg: ConsumedMessage): Promise<void> {
    this.eventsConsumedTotal += 1;
    this.options.metrics?.eventsConsumedTotal.inc({ group: this.options.groupId });
    if (msg.value === null) return; // tombstone

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(msg.value);
    } catch (err) {
      this.options.metrics?.eventsInvalidTotal.inc({ reason: 'invalid_json' });
      await this.sendToDlq(msg, err instanceof Error ? err.message : 'invalid JSON');
      return;
    }

    if (msg.topic === this.options.locationTopic) {
      const validated = LocationUpdatedEventSchema.safeParse(parsedJson);
      if (!validated.success) {
        this.options.metrics?.eventsInvalidTotal.inc({ reason: 'schema_invalid' });
        await this.sendToDlq(msg, validated.error.message);
        return;
      }
      await this.applyLocationUpdate(validated.data, msg);
      return;
    }

    if (msg.topic === this.options.presenceTopic) {
      const validated = PresenceEventSchema.safeParse(parsedJson);
      if (!validated.success) {
        this.options.metrics?.eventsInvalidTotal.inc({ reason: 'schema_invalid' });
        await this.sendToDlq(msg, validated.error.message);
        return;
      }
      if (validated.data.type === 'presence.offline') {
        await this.options.store.removeIfNotNewer(validated.data.userId, validated.data.occurredAt);
      }
    }
  }

  private async applyLocationUpdate(
    event: LocationUpdatedEvent,
    msg: ConsumedMessage,
  ): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    // After a restart, skip backlog positions older than `staleAfterMs` so stale users are never
    // resurrected onto live maps (Phase 1 review Lesson #3).
    if (now - event.receivedAt > this.options.staleAfterMs) {
      this.skippedStaleBacklog += 1;
      return;
    }

    const entry = toPresenceEntry(event, msg);
    const applied = await getProjectorTracer().startActiveSpan(
      'redis.geoadd',
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'db.system.name': 'redis',
          'db.operation.name': 'GEOADD',
        },
      },
      async (span) => {
        try {
          return await this.options.store.upsertLocation(entry, this.options.userTtlSec);
        } catch (err) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        } finally {
          span.end();
        }
      },
    );
    if (!applied) {
      this.skippedOutOfOrder += 1;
      return;
    }

    const lastLocation = toUserLastLocation(event);
    await this.options.bus.publish({
      topic: this.options.lastLocationTopic,
      key: event.userId,
      value: JSON.stringify(lastLocation),
      headers: {
        [KAFKA_HEADERS.CONTENT_TYPE]: 'application/json',
        [KAFKA_HEADERS.SCHEMA_VERSION]: '1',
        [KAFKA_HEADERS.EVENT_TYPE]: 'user.last_location',
      },
    });
  }

  /** Exposed for deterministic tests as well as the 5 s interval timer. */
  async sweepStale(): Promise<number> {
    if (this.sweeping || this.stopped) return 0;
    this.sweeping = true;
    const run = this.runSweepStale();
    this.inFlightSweep = run;
    try {
      return await run;
    } finally {
      this.inFlightSweep = null;
      this.sweeping = false;
    }
  }

  private async runSweepStale(): Promise<number> {
    const now = this.options.now ?? Date.now;
    const newId = this.options.newId ?? (() => crypto.randomUUID());

    try {
      const acquired = await this.options.store.acquireSweepLock(
        this.leaderId,
        this.sweepLockTtlMs,
      );
      if (!acquired) return 0;

      const currentNow = now();
      let lastLockRenewAt = currentNow;
      const cutoff = currentNow - this.options.staleAfterMs;
      const staleUsers = await this.options.store.findStaleUsers(cutoff);
      let emittedThisSweep = 0;

      for (const stale of staleUsers) {
        if (this.stopped) break;
        const loopNow = now();
        if (loopNow - lastLockRenewAt >= Math.floor(this.sweepLockTtlMs / 2)) {
          const renewed = await this.options.store.acquireSweepLock(
            this.leaderId,
            this.sweepLockTtlMs,
          );
          if (!renewed) break;
          lastLockRenewAt = loopNow;
        }
        try {
          const staleEvent = PresenceStaleEventSchema.parse({
            schemaVersion: 1,
            type: 'presence.stale',
            eventId: newId(),
            occurredAt: currentNow,
            userId: stale.userId,
            lastSeenAt: stale.lastSeenAt,
          });
          // Publish FIRST, remove from Redis AFTER: if Kafka is down or one publish fails,
          // the user stays in `presence:lastseen` so the next sweep retries cleanly instead of
          // silently stranding ghost markers on connected maps.
          await this.options.bus.publish({
            topic: this.options.presenceTopic,
            key: stale.userId,
            value: JSON.stringify(staleEvent),
            headers: {
              [KAFKA_HEADERS.CONTENT_TYPE]: 'application/json',
              [KAFKA_HEADERS.SCHEMA_VERSION]: '1',
              [KAFKA_HEADERS.EVENT_TYPE]: staleEvent.type,
            },
          });
          await this.options.store.removeIfNotNewer(stale.userId, stale.lastSeenAt);
          this.staleUsersEmitted += 1;
          this.options.metrics?.staleUsersEmittedTotal.inc();
          emittedThisSweep += 1;
        } catch (userErr) {
          this.options.logger.error(
            { err: userErr instanceof Error ? userErr.message : String(userErr) },
            'failed to publish presence.stale for user; leaving in Redis for next sweep',
          );
        }
      }
      return emittedThisSweep;
    } catch (err) {
      this.options.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'presence stale sweep failed',
      );
      return 0;
    }
  }

  private async sendToDlq(msg: ConsumedMessage, errorMessage: string): Promise<void> {
    this.eventsInvalidTotal += 1;
    this.options.metrics?.dlqRecordsTotal.inc({ group: this.options.groupId });
    this.options.logger.warn(
      { topic: msg.topic, partition: msg.partition, offset: msg.offset },
      'poison record routed to DLQ by presence-projector',
    );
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
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.inFlightSweep) {
      await this.inFlightSweep.catch(() => undefined);
    }
    await this.options.store.releaseSweepLock(this.leaderId).catch(() => undefined);
    await this.consumer?.stop();
  }
}
