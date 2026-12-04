import {
  ClientLocationUpdateSchema,
  KAFKA_HEADERS,
  LocationUpdatedEventSchema,
  type LocationUpdateAck,
  type LocationUpdatedEvent,
  type SessionUser,
} from '@llt/contracts';
import type { EventBus } from '@llt/kafka';
import { hashUserId } from '@llt/observability';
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
  now?: () => number;
  newId?: () => string;
}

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
    const parsed = ClientLocationUpdateSchema.safeParse(rawPayload);
    if (!parsed.success) {
      deps.logger.debug({ user: hashUserId(user.sub) }, 'rejected invalid location payload');
      return { ok: false, code: 'INVALID_PAYLOAD' };
    }
    const update = parsed.data;
    const receivedAt = now();

    // A client clock far in the future would corrupt ordering and staleness checks.
    if (update.occurredAt > receivedAt + deps.maxClockSkewMs) {
      return { ok: false, code: 'INVALID_PAYLOAD' };
    }

    // Too old to be a live position (a replayed recording, or a phone that queued for ages).
    if (receivedAt - update.occurredAt > deps.maxAgeMs) {
      return { ok: false, code: 'INVALID_PAYLOAD' };
    }

    // Atomic "first one wins". The ids are scoped to this user.
    let claim: ClaimResult;
    try {
      claim = await deps.dedupe.claim(user.sub, update.eventId);
    } catch (err) {
      deps.logger.error(
        { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
        'dedupe store unavailable',
      );
      return { ok: false, code: 'UNAVAILABLE' };
    }
    // Already produced: a true duplicate, safe to acknowledge.
    if (claim === 'done') return { ok: true, duplicate: true };
    // Another attempt is still being produced and may yet fail. Acking "duplicate" now would lose
    // the update if it does, so ask the client to retry instead.
    if (claim === 'pending') {
      return { ok: false, code: 'UNAVAILABLE', retryAfterMs: PENDING_RETRY_AFTER_MS };
    }

    // From here on, any early return must release the id: the update was NOT produced, so
    // the client's retry (same eventId) has to be allowed through rather than "deduplicated".
    try {
      const limit = await deps.limiter.take(user.sub);
      if (!limit.allowed) {
        await deps.dedupe.release(user.sub, update.eventId);
        return {
          ok: false,
          code: 'RATE_LIMITED',
          ...(limit.retryAfterMs !== undefined ? { retryAfterMs: limit.retryAfterMs } : {}),
        };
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
          { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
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
          { user: hashUserId(user.sub) },
          'rejected implausible location jump (> maxSpeedMps)',
        );
        return { ok: false, code: 'INVALID_PAYLOAD' };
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

      const result = await deps.bus.publish({
        topic: deps.topic,
        key: user.sub, // same user -> same partition -> ordered
        value: JSON.stringify(event),
        headers: {
          [KAFKA_HEADERS.CONTENT_TYPE]: 'application/json',
          [KAFKA_HEADERS.SCHEMA_VERSION]: '1',
          [KAFKA_HEADERS.EVENT_TYPE]: event.type,
        },
      });
      // Update `loc:last:<sub>` ONLY after Kafka acknowledged the accepted update.
      await plausibility
        .setLast(user.sub, currentPos)
        .catch((err: unknown) =>
          deps.logger.warn(
            { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
            'could not save last accepted position in plausibility store',
          ),
        );
      // It is in Kafka now. If remembering that fails, the id just stays "pending" until its
      // short TTL ends, so do not turn a produced update into an error for the client.
      await deps.dedupe
        .complete(user.sub, update.eventId)
        .catch((err: unknown) =>
          deps.logger.warn(
            { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
            'could not mark update as done in dedupe store',
          ),
        );
      return { ok: true, partition: result.partition, offset: result.offset };
    } catch (err) {
      await deps.dedupe.release(user.sub, update.eventId).catch(() => undefined);
      deps.logger.error(
        { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
        'location update failed before it reached Kafka',
      );
      return { ok: false, code: 'UNAVAILABLE' };
    }
  };
}
