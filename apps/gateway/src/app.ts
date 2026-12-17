import type { GatewayEnv } from '@llt/config';
import { KAFKA_HEADERS, PresenceOfflineEventSchema } from '@llt/contracts';
import type { EventBus } from '@llt/kafka';
import type { GatewayMetrics } from '@llt/observability';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import { createAdapter } from '@socket.io/redis-adapter';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { OidcProvider } from './auth/oidc.js';
import { registerAuthRoutes, type CookieNames } from './auth/routes.js';
import { Broadcaster } from './broadcaster.js';
import { NoopGatewayDatabase, type GatewayDatabase } from './db/postgres.js';
import { registerHistoryRoutes } from './history/routes.js';
import { buildAllowedOrigins } from './http/origin.js';
import { RedisDedupeStore, type DedupeStore } from './location/dedupe.js';
import { createLocationPipeline } from './location/pipeline.js';
import { RedisPlausibilityStore, type PlausibilityStore } from './location/plausibility.js';
import {
  RedisGatewayPresenceStore,
  type GatewayPresenceStore,
} from './presence/presence-reader.js';
import { RedisRateLimiter, type RateLimiter } from './ratelimit/token-bucket.js';
import { RedisSessionStore, type SessionStore } from './session/session-store.js';
import { attachSocketServer, type GatewayServer } from './socket/socket-server.js';

export interface GatewayDeps {
  config: GatewayEnv;
  redis: Redis;
  bus: EventBus;
  oidc: OidcProvider;
  logger: Logger;
  /** Postgres repository for login user upsert + history REST API (Noop default in Redis-only tests). */
  db?: GatewayDatabase;
  /** Overridable for tests; default to the Redis implementations. */
  store?: SessionStore;
  dedupe?: DedupeStore;
  limiter?: RateLimiter;
  stopLimiter?: RateLimiter;
  handshakeLimiter?: RateLimiter;
  plausibility?: PlausibilityStore;
  presence?: GatewayPresenceStore;
  /** Defaults: 5 s expiry sweep, 150 ms broadcast batching, 5 s disconnect grace. Tests shorten them. */
  sweepIntervalMs?: number;
  flushIntervalMs?: number;
  disconnectGraceMs?: number;
  socketHeartbeatIntervalMs?: number;
  /** Enable Socket.IO Redis adapter for cross-pod control events (#11). Defaults to config.SOCKET_REDIS_ADAPTER. */
  enableRedisAdapter?: boolean;
  /** Optional Prometheus metrics registry/instruments (created by `src/index.ts` in production). */
  metrics?: GatewayMetrics;
  /** How long `stop()` spreads socket disconnects over. Default 10 s (plan 05); tests use 0. */
  drainMs?: number;
}

export interface Gateway {
  app: FastifyInstance;
  io: GatewayServer;
  broadcaster: Broadcaster;
  store: SessionStore;
  /** Starts the Kafka consumer and begins listening. Returns the bound port. */
  start(port?: number, host?: string): Promise<number>;
  /** Graceful shutdown: stop accepting, drain sockets, flush, disconnect. */
  stop(): Promise<void>;
}

export function cookieNamesFor(config: GatewayEnv): { names: CookieNames; secure: boolean } {
  const secure = config.NODE_ENV === 'production';
  // The __Host- prefix makes browsers insist on Secure + Path=/ + no Domain, but it only works
  // over https. Local development is plain http, so it uses plain names there.
  return secure
    ? { secure, names: { session: '__Host-sid', loginState: '__Host-oidc-state' } }
    : { secure, names: { session: 'sid', loginState: 'oidc-state' } };
}

/**
 * Wraps the Socket.IO Redis adapter's `pubClient` so a transient Redis blip during
 * `pubClient.publish(...)` (which `@socket.io/redis-adapter` calls without `.catch()`)
 * logs a warning and resolves instead of triggering an `unhandledRejection` crash (S1).
 */
export function wrapAdapterPubClient(pubClient: Redis, logger: Logger): Redis {
  return new Proxy(pubClient, {
    get(target, prop, receiver) {
      if (prop === 'publish') {
        return (...args: Parameters<Redis['publish']>) =>
          Promise.resolve(target.publish(...args)).catch((err: unknown) => {
            logger.warn(
              { err: err instanceof Error ? err.message : String(err) },
              'socket.io redis adapter publish failed; continuing locally',
            );
            return 0;
          });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function buildGateway(deps: GatewayDeps): Promise<Gateway> {
  const { config, redis, bus, oidc, logger } = deps;
  const { names: cookieNames, secure } = cookieNamesFor(config);
  const allowedOrigins = buildAllowedOrigins(config.CORS_ALLOWED_ORIGINS, config.APP_BASE_URL);

  const db = deps.db ?? new NoopGatewayDatabase();
  const store =
    deps.store ??
    new RedisSessionStore(redis, {
      idleTtlMs: config.SESSION_IDLE_TTL_MS,
      maxAgeMs: config.SESSION_MAX_AGE_MS,
      secret: config.SESSION_SECRET,
      logger,
    });
  const dedupe = deps.dedupe ?? new RedisDedupeStore(redis, config.LOCATION_DEDUPE_TTL_SEC);
  // Plan: 1 update/s sustained, bursts of 3.
  const limiter = deps.limiter ?? new RedisRateLimiter(redis, { refillPerSec: 1, burst: 3 });
  const stopLimiter =
    deps.stopLimiter ?? new RedisRateLimiter(redis, { refillPerSec: 1, burst: 3 }, 'rl:stop:');
  const handshakeLimiter =
    deps.handshakeLimiter ??
    new RedisRateLimiter(
      redis,
      {
        refillPerSec:
          config.RATE_LIMIT_SOCKET_HANDSHAKE_MAX /
          (config.RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS / 1_000),
        burst: config.RATE_LIMIT_SOCKET_HANDSHAKE_MAX,
      },
      'rl:ws:',
    );
  const plausibility =
    deps.plausibility ?? new RedisPlausibilityStore(redis, config.LOCATION_LAST_TTL_SEC);
  const presence = deps.presence ?? new RedisGatewayPresenceStore(redis);

  if (config.NODE_ENV === 'production' && config.TRUST_PROXY === false) {
    logger.warn(
      'TRUST_PROXY is false in production: behind a reverse proxy (Caddy/nginx), all users will share one rate-limit IP bucket; set TRUST_PROXY=1 or a trusted proxy CIDR list',
    );
  }

  // NOTE: request logging stays off on purpose: /auth/callback URLs carry a one-time OIDC code.
  // Fastify 5.12 deprecates this option (replacement: logController); revisit before Fastify 6.
  const fastifyTrustProxy =
    typeof config.TRUST_PROXY === 'number'
      ? (_address: string, hop: number) => hop < (config.TRUST_PROXY as number)
      : config.TRUST_PROXY;
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    disableRequestLogging: true,
    trustProxy: fastifyTrustProxy,
  });
  await app.register(fastifyHelmet);
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    global: false, // applied per-route on /auth/* and /api/locations/history; /healthz and /readyz stay open
    redis,
  });
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Permissions-Policy', 'geolocation=(self)');
  });

  const handleLocationUpdate = createLocationPipeline({
    bus,
    dedupe,
    limiter,
    plausibility,
    topic: config.KAFKA_TOPIC,
    maxClockSkewMs: config.LOCATION_MAX_CLOCK_SKEW_MS,
    maxAgeMs: config.LOCATION_MAX_AGE_MS,
    maxSpeedMps: config.LOCATION_MAX_SPEED_MPS,
    logger,
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
  });

  const publishPresenceOffline = async (
    userId: string,
    reason: 'stopped' | 'disconnected',
  ): Promise<void> => {
    const offlineEvent = PresenceOfflineEventSchema.parse({
      schemaVersion: 1,
      type: 'presence.offline',
      eventId: crypto.randomUUID(),
      occurredAt: Date.now(),
      userId,
      reason,
    });
    await bus.publish({
      topic: config.KAFKA_PRESENCE_TOPIC,
      key: userId,
      value: JSON.stringify(offlineEvent),
      headers: {
        [KAFKA_HEADERS.CONTENT_TYPE]: 'application/json',
        [KAFKA_HEADERS.SCHEMA_VERSION]: '1',
        [KAFKA_HEADERS.EVENT_TYPE]: offlineEvent.type,
      },
    });
  };

  // Socket.IO Redis adapter (#11): carries control events (logout / session expiry) across
  // gateway pods immediately. Live location fan-out stays strictly per-pod via Kafka (`io.local`).
  const useRedisAdapter = deps.enableRedisAdapter ?? config.SOCKET_REDIS_ADAPTER;
  let adapterPubClient: Redis | undefined;
  let adapterSubClient: Redis | undefined;
  let socketAdapter: ReturnType<typeof createAdapter> | undefined;
  if (useRedisAdapter) {
    adapterPubClient = redis.duplicate();
    adapterSubClient = redis.duplicate();
    adapterPubClient.on('error', (err) =>
      logger.warn({ err: err.message }, 'socket.io redis adapter pub client error'),
    );
    adapterSubClient.on('error', (err) =>
      logger.warn({ err: err.message }, 'socket.io redis adapter sub client error'),
    );
    socketAdapter = createAdapter(wrapAdapterPubClient(adapterPubClient, logger), adapterSubClient);
  }

  const sockets = attachSocketServer({
    httpServer: app.server,
    store,
    presence,
    logger,
    allowedOrigins,
    sessionCookieName: cookieNames.session,
    settings: {
      sendIntervalMs: config.LOCATION_SEND_INTERVAL_MS,
      minIntervalMs: config.LOCATION_MIN_INTERVAL_MS,
      heartbeatMs: config.LOCATION_HEARTBEAT_MS,
      staleFadeMs: config.LOCATION_STALE_FADE_MS,
      staleAfterMs: config.LOCATION_STALE_AFTER_MS,
      clientRemoveMs: config.LOCATION_CLIENT_REMOVE_MS,
    },
    handleLocationUpdate,
    publishPresenceOffline,
    stopLimiter,
    handshakeLimiter,
    trustProxy: config.TRUST_PROXY,
    disconnectGraceMs: deps.disconnectGraceMs ?? config.LOCATION_DISCONNECT_GRACE_MS,
    ...(deps.socketHeartbeatIntervalMs !== undefined
      ? { socketHeartbeatIntervalMs: deps.socketHeartbeatIntervalMs }
      : {}),
    ...(socketAdapter ? { adapter: socketAdapter } : {}),
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
    sweepIntervalMs: deps.sweepIntervalMs ?? 5_000,
  });

  registerAuthRoutes(app, {
    store,
    oidc,
    db,
    defaultIssuer: config.OIDC_ISSUER_URL,
    logger,
    appBaseUrl: config.APP_BASE_URL,
    allowedOrigins,
    cookieNames,
    secureCookies: secure,
    sessionMaxAgeMs: config.SESSION_MAX_AGE_MS,
    encryptionKey: config.SESSION_ENCRYPTION_KEY,
    rateLimit: {
      max: config.RATE_LIMIT_AUTH_MAX,
      timeWindow: config.RATE_LIMIT_AUTH_WINDOW_MS,
    },
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
    onSessionEnded: sockets.endSession,
  });

  registerHistoryRoutes(app, {
    store,
    db,
    bus,
    plausibility,
    presence,
    lastLocationTopic: config.KAFKA_LAST_LOCATION_TOPIC,
    sessionCookieName: cookieNames.session,
    allowedOrigins,
    rateLimit: {
      max: config.RATE_LIMIT_HISTORY_MAX,
      timeWindow: config.RATE_LIMIT_HISTORY_WINDOW_MS,
    },
    logger,
  });

  let draining = false;
  app.get('/healthz', async () => ({ status: 'ok' }));
  // Postgres is intentionally NOT in /readyz: a history-DB outage must never take live tracking offline.
  app.get('/readyz', async (_req, reply) => {
    if (draining) return reply.code(503).send({ status: 'draining' });
    const [redisOk, kafkaOk] = await Promise.all([
      store.ping().catch(() => false),
      bus.healthCheck().catch(() => false),
    ]);
    const ready = redisOk && kafkaOk;
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'not_ready', redisOk, kafkaOk });
  });

  const broadcaster = new Broadcaster({
    bus,
    io: sockets.io,
    topic: config.KAFKA_TOPIC,
    presenceTopic: config.KAFKA_PRESENCE_TOPIC,
    groupId: `${config.KAFKA_BROADCASTER_GROUP}-${config.INSTANCE_ID}`,
    dlqTopic: config.KAFKA_DLQ_TOPIC,
    flushIntervalMs: deps.flushIntervalMs ?? 150,
    staleAfterMs: config.LOCATION_STALE_AFTER_MS,
    logger,
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
  });

  let stopPromise: Promise<void> | null = null;

  return {
    app,
    io: sockets.io,
    broadcaster,
    store,
    async start(port = config.PORT, host = '0.0.0.0') {
      await broadcaster.start();
      await app.listen({ port, host });
      const address = app.server.address();
      return typeof address === 'object' && address ? address.port : port;
    },
    /**
     * Shutdown order from docs/plan/05-realtime-gateway.md:
     *   /readyz -> 503 (the load balancer stops sending new connections)
     *   -> emit `server:draining` (clients know to reconnect elsewhere)
     *   -> disconnect sockets gradually over `drainMs` (no reconnect stampede)
     *   -> flush the broadcaster, leave the consumer group, close the server.
     *
     * Idempotent so calling `stop()` more than once never calls `RedisAdapter.close()` on
     * an already-quit Redis client.
     */
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        draining = true;
        sockets.stop();
        // `.local` (#11 / rolling deploy): emit `server:draining` and disconnect sockets ONLY on
        // THIS gateway pod so healthy peer replicas keep their connected sockets undisturbed.
        sockets.io.local.emit('server:draining', {});

        const drainMs = deps.drainMs ?? 10_000;
        const open = await sockets.io.local.fetchSockets();
        if (drainMs > 0 && open.length > 0) {
          open.forEach((socket, i) => {
            // (i + 1), not i: even the first socket gets a head start after `server:draining` to
            // reconnect elsewhere. With `i` the first socket was cut off on the very next tick,
            // so it was told to move and disconnected at the same moment.
            const timer = setTimeout(
              () => socket.disconnect(true),
              ((i + 1) / open.length) * drainMs,
            );
            timer.unref();
          });
          await new Promise((resolve) => setTimeout(resolve, drainMs));
        }

        await broadcaster.stop();
        await sockets.io.close(); // also closes the underlying http server
        await app.close().catch(() => undefined);
        if (adapterPubClient) await adapterPubClient.quit().catch(() => undefined);
        if (adapterSubClient) await adapterSubClient.quit().catch(() => undefined);
      })();
      return stopPromise;
    },
  };
}
