import {
  LocationUpdatedEventSchema,
  PresenceEventSchema,
  TOPIC_NAMES,
  type LocationUpdatedEvent,
  type PresenceEntry,
} from '@llt/contracts';
import type { ConsumedMessage, ConsumerHandle, EventBus } from '@llt/kafka';
import {
  extractTraceContext,
  getTracer,
  SpanKind,
  SpanStatusCode,
  type GatewayMetrics,
  type Link,
} from '@llt/observability';
import type { Logger } from 'pino';
import { AUTHENTICATED_ROOM, type GatewayServer } from './socket/socket-server.js';

export type BroadcasterIo = Pick<GatewayServer, 'to'> & {
  local?: Pick<GatewayServer, 'to'>;
};

export interface BroadcasterOptions {
  bus: EventBus;
  io: BroadcasterIo;
  topic: string;
  /** Topic carrying `presence.offline` and `presence.stale` events. */
  presenceTopic?: string;
  /**
   * One group per gateway pod (e.g. `broadcaster-gateway-1`) so EVERY pod sees EVERY event
   * and can push it to its own sockets. A shared group would split the events between pods.
   */
  groupId: string;
  /** DLQ topic for poison records (`KAFKA_DLQ_TOPIC`); defaults to the bus default when unset. */
  dlqTopic?: string;
  /** Updates are collected for this long and sent as one `location:batch` (plan: 100-250 ms). */
  flushIntervalMs: number;
  /**
   * Records received longer ago than this are dropped, not shown. After a restart the pod
   * continues from its committed offset and meets a backlog of old updates; sending those to
   * clients would show people where users WERE as if it were live.
   */
  staleAfterMs: number;
  logger: Logger;
  metrics?: Pick<
    GatewayMetrics,
    | 'socketEmitBatchSize'
    | 'locationE2eLatencySeconds'
    | 'eventsConsumedTotal'
    | 'eventsInvalidTotal'
    | 'dlqRecordsTotal'
  >;
  now?: () => number;
}

const getGatewayTracer = () => getTracer('@llt/gateway');
const MAX_BATCH_LINKS = 128;

export function toPresenceEntry(
  event: LocationUpdatedEvent,
  msg: Pick<ConsumedMessage, 'partition' | 'offset'>,
): PresenceEntry {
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

/**
 * Consumes `location-updates` and `presence-events` and fans out to this pod's authenticated sockets.
 * Per flush it keeps only the NEWEST entry per user: the map only needs the latest position,
 * and it cuts the number of socket frames a lot.
 */
export class Broadcaster {
  private pending = new Map<string, PresenceEntry>();
  private pendingLinks: Link[] = [];
  /** Short-lived offline tombstones (`userId -> offlineAtMs`) so in-flight pre-offline
   *  `location-updates` from the other topic cannot resurrect a ghost marker on live maps. */
  private readonly offlineTombstones = new Map<string, number>();
  /** Newest `receivedAt` seen per user so stale/late offline events cannot hide a live user. */
  private readonly lastSeenAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private consumer: ConsumerHandle | undefined;
  /** How many records were skipped as too old (visible in tests and the stop() log). */
  skippedStale = 0;

  constructor(private readonly options: BroadcasterOptions) {}

  /**
   * Non-negotiable Rule 1 (#11): live location fan-out (`location:batch`) and `user:offline`
   * MUST emit only to sockets on THIS gateway pod (`io.local`), never through the Socket.IO
   * Redis adapter. Every gateway pod runs its own Kafka broadcaster consumer group and fans out
   * directly from Kafka; the Redis adapter is strictly for cross-pod control events (`auth:expired`).
   */
  private localAuthenticatedRoom(): ReturnType<GatewayServer['to']> {
    return (this.options.io.local ?? this.options.io).to(AUTHENTICATED_ROOM);
  }

  private recordOfflineTombstone(userId: string, offlineAtMs: number, nowMs: number): void {
    const prev = this.offlineTombstones.get(userId);
    if (prev === undefined || offlineAtMs >= prev) {
      this.offlineTombstones.set(userId, offlineAtMs);
    }
    // Keep tombstones bounded: drop entries older than 2x staleAfterMs (at least 120 s).
    const ttlMs = Math.max(this.options.staleAfterMs * 2, 120_000);
    if (this.offlineTombstones.size > 1_000) {
      for (const [uid, ts] of this.offlineTombstones) {
        if (nowMs - ts > ttlMs) this.offlineTombstones.delete(uid);
      }
    }
  }

  async start(): Promise<void> {
    const { bus, topic, groupId, logger } = this.options;
    const presenceTopic = this.options.presenceTopic ?? TOPIC_NAMES.PRESENCE_EVENTS;
    this.consumer = await bus.subscribe(
      // Live view only needs what happens from now on; history is the history-writer's job.
      { groupId, topics: [topic, presenceTopic], fromBeginning: false },
      async (msg) => this.onMessage(msg),
    );
    this.timer = setInterval(() => this.flush(), this.options.flushIntervalMs);
    this.timer.unref();
    logger.info({ groupId, topic, presenceTopic }, 'broadcaster started');
  }

  private async onMessage(msg: ConsumedMessage): Promise<void> {
    const { bus, logger, groupId, metrics } = this.options;
    const presenceTopic = this.options.presenceTopic ?? TOPIC_NAMES.PRESENCE_EVENTS;
    const parentCtx = extractTraceContext(msg.headers);

    return getGatewayTracer().startActiveSpan(
      'kafka.consume',
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          'messaging.system': 'kafka',
          'messaging.destination.name': msg.topic,
          'messaging.operation.type': 'receive',
          'messaging.consumer.group.name': groupId,
          'messaging.destination.partition.id': String(msg.partition),
          'messaging.kafka.offset': msg.offset,
        },
      },
      parentCtx,
      async (span) => {
        metrics?.eventsConsumedTotal.inc({ group: groupId });
        try {
          if (msg.value === null) return; // tombstone: nothing to show
          const parsedJson: unknown = JSON.parse(msg.value);
          const now = (this.options.now ?? Date.now)();

          if (msg.topic === presenceTopic) {
            const presenceEvent = PresenceEventSchema.parse(parsedJson);
            if (now - presenceEvent.occurredAt > this.options.staleAfterMs) {
              this.skippedStale += 1;
              return;
            }
            if (
              presenceEvent.type === 'presence.offline' ||
              presenceEvent.type === 'presence.stale'
            ) {
              const eventTs =
                presenceEvent.type === 'presence.offline'
                  ? presenceEvent.occurredAt
                  : presenceEvent.lastSeenAt;
              const newestSeen = this.lastSeenAt.get(presenceEvent.userId);
              // Ignore an offline/stale event older than the newest live update seen for this user.
              if (newestSeen !== undefined && newestSeen > eventTs) {
                this.skippedStale += 1;
                return;
              }
              const buffered = this.pending.get(presenceEvent.userId);
              if (buffered && buffered.receivedAt <= eventTs) {
                this.pending.delete(presenceEvent.userId);
              }
              this.recordOfflineTombstone(presenceEvent.userId, eventTs, now);
              this.localAuthenticatedRoom().emit('user:offline', {
                userId: presenceEvent.userId,
                reason: presenceEvent.type === 'presence.offline' ? presenceEvent.reason : 'stale',
              });
            }
            return;
          }

          const event = LocationUpdatedEventSchema.parse(parsedJson);
          if (now - event.receivedAt > this.options.staleAfterMs) {
            this.skippedStale += 1; // history is the history-writer's job, the live map skips it
            return;
          }
          const offlineAt = this.offlineTombstones.get(event.userId);
          if (offlineAt !== undefined) {
            if (event.receivedAt <= offlineAt) {
              this.skippedStale += 1;
              return;
            }
            // Strictly newer update after offline -> user resumed sharing.
            this.offlineTombstones.delete(event.userId);
          }
          const prevSeen = this.lastSeenAt.get(event.userId);
          if (prevSeen === undefined || event.receivedAt > prevSeen) {
            this.lastSeenAt.set(event.userId, event.receivedAt);
            if (this.lastSeenAt.size > 10_000) {
              const ttlMs = Math.max(this.options.staleAfterMs * 2, 120_000);
              for (const [uid, ts] of this.lastSeenAt) {
                if (now - ts > ttlMs) this.lastSeenAt.delete(uid);
              }
            }
          }
          const entry = toPresenceEntry(event, msg);
          const current = this.pending.get(entry.userId);
          // Partitions are per user, so order is normally kept; this guards against the odd retry.
          if (!current || entry.receivedAt >= current.receivedAt) {
            this.pending.set(entry.userId, entry);
          }
          if (this.pendingLinks.length < MAX_BATCH_LINKS) {
            this.pendingLinks.push({ context: span.spanContext() });
          }
        } catch (err) {
          // S4: never put raw err.message on OTel spans (Node 24 JSON.parse quotes payload bytes
          // such as lat/lng/userId); emit a fixed low-cardinality status code instead.
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: err instanceof SyntaxError ? 'parse_error' : 'schema_invalid',
          });
          metrics?.eventsInvalidTotal.inc({ reason: 'broadcaster_parse' });
          // A bad record must not stop the consumer. Park it in the DLQ and carry on.
          logger.warn(
            { topic: msg.topic, partition: msg.partition, offset: msg.offset },
            'unparseable record sent to DLQ by broadcaster',
          );
          await bus
            .publishDlq({
              sourceTopic: msg.topic,
              sourcePartition: msg.partition,
              sourceOffset: msg.offset,
              key: msg.key,
              rawValue: msg.value,
              errorMessage: err instanceof Error ? err.message : String(err),
              ...(this.options.dlqTopic ? { dlqTopic: this.options.dlqTopic } : {}),
            })
            .then(() => {
              metrics?.dlqRecordsTotal.inc({ group: groupId });
            })
            .catch((dlqErr: unknown) =>
              logger.error({ err: String(dlqErr) }, 'could not publish to DLQ'),
            );
        } finally {
          span.end();
        }
      },
    );
  }

  /** Sends everything collected so far. Exposed for tests; normally called by the timer. */
  flush(): void {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    const links = this.pendingLinks;
    this.pending = new Map();
    this.pendingLinks = [];

    const nowMs = (this.options.now ?? Date.now)();
    const emitSpan = getGatewayTracer().startSpan('socket.emit location:batch', {
      kind: SpanKind.PRODUCER,
      links,
      attributes: {
        'socket.batch.size': batch.length,
        'messaging.consumer.group.name': this.options.groupId,
      },
    });
    try {
      this.localAuthenticatedRoom().emit('location:batch', batch);
      this.options.metrics?.socketEmitBatchSize.observe(batch.length);
      if (this.options.metrics) {
        for (const entry of batch) {
          const lagSec = Math.max(0, (nowMs - entry.occurredAt) / 1_000);
          this.options.metrics.locationE2eLatencySeconds.observe(lagSec);
        }
      }
    } finally {
      emitSpan.end();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.flush();
    if (this.skippedStale > 0) {
      this.options.logger.info({ skippedStale: this.skippedStale }, 'skipped stale records');
    }
    await this.consumer?.stop();
  }
}
