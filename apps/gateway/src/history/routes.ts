import { KAFKA_HEADERS } from '@llt/contracts';
import { hashUserId } from '@llt/observability';
import type { EventBus } from '@llt/kafka';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { sessionFromRequest, type RouteRateLimit } from '../auth/routes.js';
import type { GatewayDatabase } from '../db/postgres.js';
import { isAllowedOrigin } from '../http/origin.js';
import type { PlausibilityStore } from '../location/plausibility.js';
import type { GatewayPresenceStore } from '../presence/presence-reader.js';
import type { SessionStore } from '../session/session-store.js';

const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000; // 30-day retention horizon
const DEFAULT_WINDOW_MS = 30 * 60 * 1_000; // 30m default (docs/plan/08-frontend.md Part 2)

/**
 * Strict query schema: rejects any unknown query key such as `?userId=bob` so a caller
 * cannot even attempt to ask for another user's trail; identity is always `session.user.sub`.
 */
const HistoryQuerySchema = z
  .strictObject({
    window: z
      .string()
      .regex(/^\d{1,4}(s|m|h|d)$/, 'window must look like 30m, 2h, or 7d')
      .optional(),
    from: z.string().min(1).optional(),
    to: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(5_000).default(1_000),
  })
  .refine((q) => !(q.window && (q.from || q.to)), {
    message: 'specify either `window` or `from`/`to`, not both',
  });

export function parseWindowMs(spec: string): number | null {
  const match = /^(\d{1,4})(s|m|h|d)$/.exec(spec);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2];
  if (amount <= 0) return null;
  const mult = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const ms = amount * mult;
  return ms <= MAX_WINDOW_MS ? ms : null;
}

function parseTimestamp(raw: string): Date | null {
  // Accept epoch milliseconds (>= 12 digits) or ISO-8601 date strings; reject ambiguous short
  // numerics like 10-digit epoch seconds that would otherwise silently parse as 1970.
  if (/^\d+$/.test(raw)) {
    if (raw.length < 12) return null;
    const d = new Date(Number(raw));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface HistoryRoutesDeps {
  store: SessionStore;
  db: GatewayDatabase;
  bus: Pick<EventBus, 'publish'>;
  plausibility: PlausibilityStore;
  presence: GatewayPresenceStore;
  lastLocationTopic: string;
  sessionCookieName: string;
  allowedOrigins: Set<string>;
  rateLimit?: RouteRateLimit;
  logger: Logger;
  now?: () => number;
}

export function registerHistoryRoutes(app: FastifyInstance, deps: HistoryRoutesDeps): void {
  const now = deps.now ?? Date.now;
  const historyRateLimitConfig = deps.rateLimit
    ? {
        config: {
          rateLimit: {
            max: deps.rateLimit.max,
            timeWindow: deps.rateLimit.timeWindow,
            keyGenerator: (req: FastifyRequest) => {
              const sid = req.cookies[deps.sessionCookieName];
              return sid
                ? `rl:http:history:sid:${deps.store.roomId(sid)}`
                : `rl:http:history:ip:${req.ip}`;
            },
          },
        },
      }
    : {};

  // Owner-only GeoJSON LineString of the signed-in user's stored history trail.
  app.get(
    '/api/locations/history',
    historyRateLimitConfig,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const session = await sessionFromRequest(request, deps.store, deps.sessionCookieName);
      if (!session) return reply.code(401).send({ error: 'unauthenticated' });

      const parsed = HistoryQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_query' });
      }

      const nowMs = now();
      let fromDate: Date;
      let toDate: Date;

      if (parsed.data.from || parsed.data.to) {
        const toParsed = parsed.data.to ? parseTimestamp(parsed.data.to) : new Date(nowMs);
        const fromParsed = parsed.data.from
          ? parseTimestamp(parsed.data.from)
          : toParsed
            ? new Date(toParsed.getTime() - DEFAULT_WINDOW_MS)
            : null;
        if (!fromParsed || !toParsed || fromParsed.getTime() > toParsed.getTime()) {
          return reply.code(400).send({ error: 'invalid_query' });
        }
        if (toParsed.getTime() - fromParsed.getTime() > MAX_WINDOW_MS) {
          return reply.code(400).send({ error: 'window_too_large' });
        }
        fromDate = fromParsed;
        toDate = toParsed;
      } else {
        const windowMs = parsed.data.window ? parseWindowMs(parsed.data.window) : DEFAULT_WINDOW_MS;
        if (!windowMs) return reply.code(400).send({ error: 'invalid_query' });
        toDate = new Date(nowMs);
        fromDate = new Date(nowMs - windowMs);
      }

      const userId = session.record.user.sub;
      try {
        const points = await deps.db.getUserHistory({
          userId,
          from: fromDate,
          to: toDate,
          limit: parsed.data.limit,
        });

        reply.header('Cache-Control', 'no-store');
        // RFC 7946 §3.1.4: a GeoJSON LineString requires >= 2 positions; return `geometry: null`
        // when fewer than 2 points exist so the Feature stays strictly valid GeoJSON.
        return {
          type: 'Feature' as const,
          geometry:
            points.length >= 2
              ? {
                  type: 'LineString' as const,
                  coordinates: points.map((p) => [p.lng, p.lat] as [number, number]),
                }
              : null,
          properties: {
            userId,
            from: fromDate.toISOString(),
            to: toDate.toISOString(),
            count: points.length,
            timestamps: points.map((p) => p.recordedAt.toISOString()),
          },
        };
      } catch (err) {
        deps.logger.error(
          { user: hashUserId(userId), err: err instanceof Error ? err.message : String(err) },
          'failed to read user location history',
        );
        return reply.code(503).send({ error: 'history_unavailable' });
      }
    },
  );

  // Right-to-erasure (docs/plan/06-auth-security.md): owner-only + Origin check (CSRF).
  app.delete(
    '/api/locations/history',
    historyRateLimitConfig,
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!isAllowedOrigin(request.headers.origin, deps.allowedOrigins)) {
        return reply.code(403).send({ error: 'forbidden_origin' });
      }
      const session = await sessionFromRequest(request, deps.store, deps.sessionCookieName);
      if (!session) return reply.code(401).send({ error: 'unauthenticated' });

      const userId = session.record.user.sub;
      try {
        // No timestamp is passed: `erased_at` is stamped by the DB clock inside the erase transaction.
        const { deletedRows, erasedAt } = await deps.db.deleteUserHistory(userId);
        await deps.plausibility.clearLast(userId).catch(() => undefined);
        // Clear live presence and write the offline tombstone at the erase time, so a lagging
        // pre-erase `location-updates` record cannot be re-added to Redis or re-published to the
        // compacted topic by the projector (its UPSERT guard drops `receivedAt <= erasedAt`).
        await deps.presence
          .clearPresence(userId, erasedAt.getTime())
          .catch((err: unknown) =>
            deps.logger.warn(
              { user: hashUserId(userId), err: err instanceof Error ? err.message : String(err) },
              'could not clear live presence during erasure',
            ),
          );
        // Tombstone on the compacted `user-last-location` topic removes retained state in Kafka too.
        await deps.bus
          .publish({
            topic: deps.lastLocationTopic,
            key: userId,
            value: null,
            headers: {
              [KAFKA_HEADERS.EVENT_TYPE]: 'user.erased',
            },
          })
          .catch((err: unknown) =>
            deps.logger.warn(
              { user: hashUserId(userId), err: err instanceof Error ? err.message : String(err) },
              'could not publish erasure tombstone to compacted topic',
            ),
          );

        deps.logger.info({ user: hashUserId(userId), deletedRows }, 'erased user location history');
        return { ok: true, deletedRows };
      } catch (err) {
        deps.logger.error(
          { user: hashUserId(userId), err: err instanceof Error ? err.message : String(err) },
          'failed to erase user location history',
        );
        return reply.code(503).send({ error: 'history_unavailable' });
      }
    },
  );
}
