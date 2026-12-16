import {
  ClientLocationUpdateSchema,
  KAFKA_HEADERS,
  LocationUpdatedEventSchema,
  type LocationUpdateAck,
  type LocationUpdatedEvent,
  type SessionUser,
} from '@llt/contracts';
import type { EventBus } from '@llt/kafka';
import {
  getTracer,
  hashUserId,
  SpanKind,
  SpanStatusCode,
  type GatewayMetrics,
} from '@llt/observability';
import type { Logger } from 'pino';
import type { RateLimiter } from '../ratelimit/token-bucket.js';
import type { ClaimResult, DedupeStore } from './dedupe.js';
import {
  InMemoryPlausibilityStore,
  isPlausibleMove,
  type LastAcceptedPosition,
  type PlausibilityStore,
} from './plausibility.js';

/** Told to a client whose retry arrived while the first attempt is still being produced. */
const PENDING_RETRY_AFTER_MS = 1_000;

export interface LocationPipelineDeps {
  bus: Pick<EventBus, 'publish'>;
  dedupe: DedupeStore;
  limiter: RateLimiter;
  plausibility?: PlausibilityStore;
  topic: string;
  maxClockSkewMs: number;
  /** Oldest accepted `occurredAt`, compared with the server clock. */
  maxAgeMs: number;
  /** Maximum implied speed (m/s) between consecutive updates per user (default 300 m/s). */
  maxSpeedMps?: number;
  logger: Logger;
  metrics?: Pick<GatewayMetrics, 'locationUpdatesTotal' | 'kafkaProduceDurationSeconds'>;
  now?: () => number;
  newId?: () => string;
}

const getGatewayTracer = () => getTracer('@llt/gateway');

/**
 * location:update pipeline (docs/plan/05-realtime-gateway.md):
 *   Zod parse -> time checks -> dedupe -> rate limit -> plausibility -> enrich -> produce -> ack
 *
 * The caller has already checked the session. `user` comes from that session, never from
 * the payload: ClientLocationUpdateSchema is strict, so a payload carrying `userId` fails
 * validation and nothing is produced.
 */
export function createLocationPipeline(deps: LocationPipelineDeps) {
  const now = deps.now ?? Date.now;
  const plausibility = deps.plausibility ?? new InMemoryPlausibilityStore();
  const maxSpeedMps = deps.maxSpeedMps ?? 300;

  return async function handleLocationUpdate(
    user: SessionUser,
    rawPayload: unknown,
  ): Promise<LocationUpdateAck> {
    const userHash = hashUserId(user.sub);
    return getGatewayTracer().startActiveSpan(
      'socket location:update',
      {
        kind: SpanKind.SERVER,
        attributes: {
          'enduser.id.hash': userHash,
        },
      },
      async (rootSpan) => {
        const recordResult = (
          resultLabel: 'ok' | 'duplicate' | 'invalid' | 'rate_limited' | 'unavailable',
          ack: LocationUpdateAck,
        ): LocationUpdateAck => {
          rootSpan.setAttribute('location.result', resultLabel);
          if (!ack.ok && resultLabel === 'unavailable') {
            rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: ack.code });
          } else {
            rootSpan.setStatus({ code: SpanStatusCode.OK });
          }
          deps.metrics?.locationUpdatesTotal.inc({ result: resultLabel });
          return ack;
        };

        try {
          const parsed = ClientLocationUpdateSchema.safeParse(rawPayload);
          if (!parsed.success) {
            deps.logger.debug({ user: userHash }, 'rejected invalid location payload');
            return recordResult('invalid', { ok: false, code: 'INVALID_PAYLOAD' });
          }
          const update = parsed.data;
          rootSpan.setAttribute('location.source', update.source);
          const receivedAt = now();

          // A client clock far in the future would corrupt ordering and staleness checks.
          if (update.occurredAt > receivedAt + deps.maxClockSkewMs) {
            return recordResult('invalid', { ok: false, code: 'INVALID_PAYLOAD' });
          }

          // Too old to be a live position (a replayed recording, or a phone that queued for ages).
          if (receivedAt - update.occurredAt > deps.maxAgeMs) {
            return recordResult('invalid', { ok: false, code: 'INVALID_PAYLOAD' });
          }

          // Atomic "first one wins". The ids are scoped to this user.
          let claim: ClaimResult;
          try {
            claim = await getGatewayTracer().startActiveSpan(
              'redis dedupe',
              {
                kind: SpanKind.CLIENT,
                attributes: { 'db.system.name': 'redis', 'db.operation.name': 'SET' },
              },
              async (span) => {
                try {
                  return await deps.dedupe.claim(user.sub, update.eventId);
                } finally {
                  span.end();
                }
              },
            );
          } catch (err) {
            deps.logger.error(
              { user: userHash, err: err instanceof Error ? err.message : String(err) },
              'dedupe store unavailable',
            );
            return recordResult('unavailable', { ok: false, code: 'UNAVAILABLE' });
          }
          // Already produced: a true duplicate, safe to acknowledge.
          if (claim === 'done') return recordResult('duplicate', { ok: true, duplicate: true });
          // Another attempt is still being produced and may yet fail. Acking "duplicate" now would lose
          // the update if it does, so ask the client to retry instead.
          if (claim === 'pending') {
            return recordResult('unavailable', {
              ok: false,
              code: 'UNAVAILABLE',
              retryAfterMs: PENDING_RETRY_AFTER_MS,
            });
          }

          // From here on, any early return must release the id: the update was NOT produced, so
          // the client's retry (same eventId) has to be allowed through rather than "deduplicated".
          try {
            const limit = await getGatewayTracer().startActiveSpan(
              'redis ratelimit',
              {
                kind: SpanKind.CLIENT,
                attributes: { 'db.system.name': 'redis', 'db.operation.name': 'EVAL' },
              },
              async (span) => {
                try {
                  return await deps.limiter.take(user.sub);
                } finally {
                  span.end();
                }
              },
            );
            if (!limit.allowed) {
              await deps.dedupe.release(user.sub, update.eventId);
              return recordResult('rate_limited', {
                ok: false,
                code: 'RATE_LIMITED',
                ...(limit.retryAfterMs !== undefined ? { retryAfterMs: limit.retryAfterMs } : {}),
              });
            }

            // Plausibility check (plan 05/06/07): reject physically impossible teleports (>300 m/s on
            // server `receivedAt`) before Kafka so every record on `location-updates` is plausible.
            // Fail-open policy on Redis error: `loc:last:<sub>` is a best-effort 60 s cache (absent on
            // a user's first update anyway). If reading it fails, log at WARN (never silent!) and treat
            // as no prior fix so transient cache glitches never drop real movement (plan 03).
            let previousPos: LastAcceptedPosition | null = null;
            try {
              previousPos = await plausibility.getLast(user.sub);
            } catch (err) {
              deps.logger.warn(
                { user: userHash, err: err instanceof Error ? err.message : String(err) },
                'plausibility store read failed; failing open so live update is not dropped',
              );
            }

            const currentPos: LastAcceptedPosition = {
              lat: update.lat,
              lng: update.lng,
              receivedAt,
            };
            if (!isPlausibleMove(previousPos, currentPos, maxSpeedMps)) {
              await deps.dedupe.release(user.sub, update.eventId);
              deps.logger.debug(
                { user: userHash },
                'rejected implausible location jump (> maxSpeedMps)',
              );
              return recordResult('invalid', { ok: false, code: 'INVALID_PAYLOAD' });
            }

            const event: LocationUpdatedEvent = LocationUpdatedEventSchema.parse({
              schemaVersion: 1,
              type: 'location.updated',
              eventId: update.eventId,
              occurredAt: update.occurredAt,
              receivedAt,
              userId: user.sub,
              displayName: user.displayName,
              position: {
                lat: update.lat,
                lng: update.lng,
                accuracyM: update.accuracyM,
                headingDeg: update.headingDeg,
                speedMps: update.speedMps,
              },
              source: update.source,
            });

            // `kafka.produce` span is active when `deps.bus.publish` calls `injectTraceHeaders()`,
            // propagating W3C `traceparent` to every Kafka consumer (broadcaster, history-writer, projector).
            const result = await getGatewayTracer().startActiveSpan(
              'kafka.produce',
              {
                kind: SpanKind.PRODUCER,
                attributes: {
                  'messaging.system': 'kafka',
                  'messaging.destination.name': deps.topic,
                  'messaging.operation.type': 'publish',
                  'messaging.kafka.message.key': userHash,
                },
              },
              async (produceSpan) => {
                const startMs = performance.now();
                try {
                  const published = await deps.bus.publish({
                    topic: deps.topic,
                    key: user.sub, // same user -> same partition -> ordered
                    value: JSON.stringify(event),
                    headers: {
                      [KAFKA_HEADERS.CONTENT_TYPE]: 'application/json',
                      [KAFKA_HEADERS.SCHEMA_VERSION]: '1',
                      [KAFKA_HEADERS.EVENT_TYPE]: event.type,
                    },
                  });
                  produceSpan.setAttribute(
                    'messaging.destination.partition.id',
                    String(published.partition),
                  );
                  produceSpan.setAttribute('messaging.kafka.offset', published.offset);
                  return published;
                } catch (err) {
                  produceSpan.setStatus({
                    code: SpanStatusCode.ERROR,
                    message: err instanceof Error ? err.message : String(err),
                  });
                  throw err;
                } finally {
                  deps.metrics?.kafkaProduceDurationSeconds.observe(
                    (performance.now() - startMs) / 1_000,
                  );
                  produceSpan.end();
                }
              },
            );

            // Update `loc:last:<sub>` ONLY after Kafka acknowledged the accepted update.
            await plausibility
              .setLast(user.sub, currentPos)
              .catch((err: unknown) =>
                deps.logger.warn(
                  { user: userHash, err: err instanceof Error ? err.message : String(err) },
                  'could not save last accepted position in plausibility store',
                ),
              );
            // It is in Kafka now. If remembering that fails, the id just stays "pending" until its
            // short TTL ends, so do not turn a produced update into an error for the client.
            await deps.dedupe
              .complete(user.sub, update.eventId)
              .catch((err: unknown) =>
                deps.logger.warn(
                  { user: userHash, err: err instanceof Error ? err.message : String(err) },
                  'could not mark update as done in dedupe store',
                ),
              );
            return recordResult('ok', {
              ok: true,
              partition: result.partition,
              offset: result.offset,
            });
          } catch (err) {
            await deps.dedupe.release(user.sub, update.eventId).catch(() => undefined);
            deps.logger.error(
              { user: userHash, err: err instanceof Error ? err.message : String(err) },
              'location update failed before it reached Kafka',
            );
            return recordResult('unavailable', { ok: false, code: 'UNAVAILABLE' });
          }
        } finally {
          rootSpan.end();
        }
      },
    );
  };
}
