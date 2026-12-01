import {
  LocationUpdatedEventSchema,
  PresenceEventSchema,
  TOPIC_NAMES,
  type LocationUpdatedEvent,
  type PresenceEntry,
} from '@llt/contracts';
import type { ConsumedMessage, ConsumerHandle, EventBus } from '@llt/kafka';
import type { Logger } from 'pino';
import { AUTHENTICATED_ROOM, type GatewayServer } from './socket/socket-server.js';

export interface BroadcasterOptions {
  bus: EventBus;
  io: Pick<GatewayServer, 'to'>;
  topic: string;
  /** Topic carrying `presence.offline` and `presence.stale` events. */
  presenceTopic?: string;
  /**
   * One group per gateway pod (e.g. `broadcaster-gateway-1`) so EVERY pod sees EVERY event
   * and can push it to its own sockets. A shared group would split the events between pods.
   */
  groupId: string;
  /** Updates are collected for this long and sent as one `location:batch` (plan: 100-250 ms). */
  flushIntervalMs: number;
  /**
   * Records received longer ago than this are dropped, not shown. After a restart the pod
   * continues from its committed offset and meets a backlog of old updates; sending those to
   * clients would show people where users WERE as if it were live.
   */
  staleAfterMs: number;
  logger: Logger;
  now?: () => number;
}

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
  private timer: NodeJS.Timeout | undefined;
  private consumer: ConsumerHandle | undefined;
  /** How many records were skipped as too old (visible in tests and the stop() log). */
  skippedStale = 0;

  constructor(private readonly options: BroadcasterOptions) {}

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
    const { bus, logger } = this.options;
    const presenceTopic = this.options.presenceTopic ?? TOPIC_NAMES.PRESENCE_EVENTS;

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
        if (presenceEvent.type === 'presence.offline') {
          this.pending.delete(presenceEvent.userId);
          this.options.io.to(AUTHENTICATED_ROOM).emit('user:offline', {
            userId: presenceEvent.userId,
            reason: presenceEvent.reason,
          });
        } else if (presenceEvent.type === 'presence.stale') {
          this.pending.delete(presenceEvent.userId);
          this.options.io.to(AUTHENTICATED_ROOM).emit('user:offline', {
            userId: presenceEvent.userId,
            reason: 'stale',
          });
        }
        return;
      }

      const event = LocationUpdatedEventSchema.parse(parsedJson);
      if (now - event.receivedAt > this.options.staleAfterMs) {
        this.skippedStale += 1; // history is the history-writer's job, the live map skips it
        return;
      }
      const entry = toPresenceEntry(event, msg);
      const current = this.pending.get(entry.userId);
      // Partitions are per user, so order is normally kept; this guards against the odd retry.
      if (!current || entry.receivedAt >= current.receivedAt) this.pending.set(entry.userId, entry);
    } catch (err) {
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
        })
        .catch((dlqErr: unknown) =>
          logger.error({ err: String(dlqErr) }, 'could not publish to DLQ'),
        );
    }
  }

  /** Sends everything collected so far. Exposed for tests; normally called by the timer. */
  flush(): void {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    this.pending = new Map();
    this.options.io.to(AUTHENTICATED_ROOM).emit('location:batch', batch);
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
