import type { Server as HttpServer } from 'node:http';
import {
  type ClientToServerEvents,
  type LocationUpdateAck,
  type PresenceOfflineReason,
  type ServerToClientEvents,
  type SessionSettings,
  type SessionUser,
} from '@llt/contracts';
import { hashUserId, type GatewayMetrics } from '@llt/observability';
import { parse as parseCookie } from 'cookie';
import type { Logger } from 'pino';
import { Server, type Socket } from 'socket.io';
import { isAllowedOrigin } from '../http/origin.js';
import {
  InMemoryGatewayPresenceStore,
  type GatewayPresenceStore,
} from '../presence/presence-reader.js';
import { InMemoryRateLimiter, type RateLimiter } from '../ratelimit/token-bucket.js';
import type { SessionStore } from '../session/session-store.js';

export interface SocketData {
  user: SessionUser;
  sessionId: string;
  /** True only once `presence.registerSocket` has succeeded for this socket. */
  presenceRegistered?: boolean;
}

export type GatewayServer = Server<ClientToServerEvents, ServerToClientEvents, object, SocketData>;
type GatewaySocket = Socket<ClientToServerEvents, ServerToClientEvents, object, SocketData>;

export const AUTHENTICATED_ROOM = 'authenticated';

export interface SocketServerDeps {
  httpServer: HttpServer;
  store: SessionStore;
  presence?: GatewayPresenceStore;
  logger: Logger;
  allowedOrigins: Set<string>;
  sessionCookieName: string;
  settings: SessionSettings;
  /** The location:update pipeline (validation, dedupe, rate limit, plausibility, produce). */
  handleLocationUpdate: (user: SessionUser, payload: unknown) => Promise<LocationUpdateAck>;
  /** Publishes `presence.offline` to `presence-events` on `sharing:stop` or post-grace disconnect. */
  publishPresenceOffline?: (
    userId: string,
    reason: Extract<PresenceOfflineReason, 'stopped' | 'disconnected'>,
  ) => Promise<void>;
  /** Rate limiter for `sharing:stop` events (stops unthrottled offline fan-out spam). */
  stopLimiter?: RateLimiter;
  /** Per-IP rate limiter for Socket.IO handshakes (stops connection flood before session lookup). */
  handshakeLimiter?: RateLimiter;
  /** Matches Fastify's `trustProxy`: ignore `X-Forwarded-For` unless behind a trusted reverse proxy. */
  trustProxy?: boolean | number | string | string[];
  /** Grace window (ms) after disconnect before checking `presence:sockets:<sub>` == 0 (plan: 5 s). */
  disconnectGraceMs?: number;
  /** How often connected sockets refresh their lease in `presence:sockets:<sub>` (default 20 s). */
  socketHeartbeatIntervalMs?: number;
  /** Optional Socket.IO adapter factory (e.g. `@socket.io/redis-adapter`) for cross-pod control events (#11). */
  adapter?: Parameters<GatewayServer['adapter']>[0];
  metrics?: Pick<GatewayMetrics, 'socketConnections' | 'locationUpdatesTotal'>;
  /** How often connected sockets are re-checked for an expired session. */
  sweepIntervalMs: number;
  now?: () => number;
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function isLoopbackIp(ip: string): boolean {
  const norm = normalizeIp(ip);
  return norm === '127.0.0.1' || norm === '::1';
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const oct = Number(part);
    if (oct < 0 || oct > 255) return null;
    n = (n << 8) | oct;
  }
  return n >>> 0;
}

function ipMatchesTrustedEntry(remoteIp: string, entry: string): boolean {
  const normRemote = normalizeIp(remoteIp);
  const normEntry = normalizeIp(entry);
  if (normEntry.toLowerCase() === 'loopback') return isLoopbackIp(normRemote);
  if (normRemote === normEntry) return true;
  if (normEntry.includes('/')) {
    const [base, prefixStr] = normEntry.split('/');
    const prefix = Number(prefixStr);
    const remoteInt = ipv4ToInt(normRemote);
    const baseInt = base ? ipv4ToInt(base) : null;
    if (
      remoteInt !== null &&
      baseInt !== null &&
      Number.isInteger(prefix) &&
      prefix >= 0 &&
      prefix <= 32
    ) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (remoteInt & mask) === (baseInt & mask);
    }
  }
  return false;
}

/**
 * Derives the client IP for Socket.IO handshake rate limiting using the same trust rules as
 * Fastify's `trustProxy`: ignores `X-Forwarded-For` when `trustProxy` is false so clients
 * connecting directly cannot spoof their IP bucket.
 */
export function clientIpFromHandshake(
  socket: Pick<GatewaySocket, 'handshake'>,
  trustProxy: boolean | number | string | string[] | undefined,
): string {
  const remote = socket.handshake.address || 'unknown';
  if (!trustProxy || trustProxy === 0) return remote;

  const rawXff = socket.handshake.headers['x-forwarded-for'];
  const headerValue = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
  if (!headerValue) return remote;
  const xff = headerValue
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length === 0) return remote;

  if (trustProxy === true) return xff[0] ?? remote;
  if (typeof trustProxy === 'number') {
    const chain = [...xff, remote];
    const idx = Math.max(0, chain.length - 1 - trustProxy);
    return chain[idx] ?? remote;
  }
  const allowedProxies = Array.isArray(trustProxy) ? trustProxy : [trustProxy];
  // Walk right-to-left (matching Fastify / proxy-addr): skip trusted proxy hops from the
  // immediate peer inward and return the first untrusted address so clients cannot spoof
  // leftmost X-Forwarded-For entries.
  const chain = [...xff, remote];
  for (let i = chain.length - 1; i > 0; i--) {
    const hop = chain[i]!;
    if (!allowedProxies.some((entry) => ipMatchesTrustedEntry(hop, entry))) {
      return hop;
    }
  }
  return chain[0] ?? remote;
}

export function attachSocketServer(deps: SocketServerDeps): {
  io: GatewayServer;
  /** Tells every socket of one session that it is over, then closes them (logout). */
  endSession: (roomId: string) => void;
  stop: () => void;
} {
  const { store, logger } = deps;
  const presence = deps.presence ?? new InMemoryGatewayPresenceStore();
  const publishOffline = deps.publishPresenceOffline ?? (async () => {});
  const stopLimiter = deps.stopLimiter ?? new InMemoryRateLimiter({ refillPerSec: 1, burst: 3 });
  const handshakeLimiter = deps.handshakeLimiter;
  const disconnectGraceMs = deps.disconnectGraceMs ?? 5_000;
  const socketHeartbeatIntervalMs = deps.socketHeartbeatIntervalMs ?? 20_000;
  const now = deps.now ?? Date.now;
  const graceTimers = new Set<NodeJS.Timeout>();
  let stopped = false;
  let inFlightHeartbeat: Promise<void> | null = null;

  const io: GatewayServer = new Server(deps.httpServer, {
    // The biggest valid update is a few hundred bytes. This closes the socket on anything larger.
    maxHttpBufferSize: 4096,
    transports: ['websocket', 'polling'],
    ...(deps.adapter ? { adapter: deps.adapter } : {}),
    // Browsers send cookies on cross-site WebSocket upgrades, so we check Origin ourselves.
    allowRequest: (req, callback) => {
      const ok = isAllowedOrigin(req.headers.origin, deps.allowedOrigins);
      if (!ok) logger.warn({ origin: req.headers.origin ?? null }, 'socket refused: bad origin');
      callback(ok ? null : 'origin not allowed', ok);
    },
    cors: { origin: [...deps.allowedOrigins], credentials: true },
  });

  const expire = (socket: GatewaySocket) => {
    socket.emit('auth:expired', {});
    socket.disconnect(true);
  };

  // Handshake auth: rate-limit per client IP first, then require a live session cookie.
  io.use(async (socket, next) => {
    try {
      if (handshakeLimiter) {
        const ip = clientIpFromHandshake(socket, deps.trustProxy);
        const limit = await handshakeLimiter.take(ip);
        if (!limit.allowed) {
          logger.warn({ ip }, 'socket handshake rate-limited');
          return next(new Error('rate_limited'));
        }
      }
      const cookies = parseCookie(socket.handshake.headers.cookie ?? '');
      const sessionId = cookies[deps.sessionCookieName];
      const record = sessionId ? await store.get(sessionId) : null;
      if (!sessionId || !record) return next(new Error('unauthorized'));
      // Identity comes from the server-side session and nowhere else.
      socket.data.user = record.user;
      socket.data.sessionId = sessionId;
      next();
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'handshake failed');
      next(new Error('unavailable'));
    }
  });

  io.on('connection', (socket) => {
    const { user, sessionId } = socket.data;
    let isSharing = false;
    socket.data.presenceRegistered = false;
    deps.metrics?.socketConnections.inc();

    // Register this specific socketId in `presence:sockets:<sub>` with a short lease TTL.
    // On disconnect, `unregisterSocket` runs ONLY if registration actually succeeded, so a
    // failed connect write never steals another live socket's count.
    const registerPromise = presence
      .registerSocket(user.sub, socket.id, now())
      .then(() => {
        socket.data.presenceRegistered = true;
      })
      .catch((err: unknown) => {
        logger.warn(
          { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
          'could not register presence socket',
        );
      });

    void socket.join([AUTHENTICATED_ROOM, `user:${user.sub}`, `sid:${store.roomId(sessionId)}`]);
    logger.info({ user: hashUserId(user.sub) }, 'socket connected');

    socket.emit('session:ready', { user, settings: deps.settings });
    void presence
      .getSnapshot(now(), deps.settings.staleAfterMs)
      .catch((err: unknown) => {
        logger.warn(
          { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
          'could not read presence snapshot from Redis',
        );
        return [];
      })
      .then((entries) => {
        if (socket.connected) socket.emit('presence:snapshot', entries);
      });

    socket.on('location:update', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      try {
        // Every event re-checks the session (slides the idle timeout while the user is active).
        if (!(await store.get(socket.data.sessionId))) {
          deps.metrics?.locationUpdatesTotal.inc({ result: 'session_expired' });
          reply({ ok: false, code: 'SESSION_EXPIRED' });
          expire(socket);
          return;
        }
        const ackResult = await deps.handleLocationUpdate(socket.data.user, payload);
        if (ackResult.ok) {
          isSharing = true;
        }
        reply(ackResult);
      } catch (err) {
        deps.metrics?.locationUpdatesTotal.inc({ result: 'unavailable' });
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'update crashed');
        reply({ ok: false, code: 'UNAVAILABLE' });
      }
    });

    socket.on('sharing:stop', async () => {
      // Check and clear `isSharing` synchronously before any `await` so back-to-back
      // `sharing:stop` packets from the same socket can never race past the guard.
      if (!isSharing) return;
      isSharing = false;
      try {
        if (!(await store.get(socket.data.sessionId))) {
          expire(socket);
          return;
        }
        const limit = await stopLimiter.take(user.sub);
        if (!limit.allowed) return;
        await publishOffline(user.sub, 'stopped');
      } catch (err) {
        logger.error(
          { user: hashUserId(user.sub), err: err instanceof Error ? err.message : String(err) },
          'sharing:stop failed to publish offline event',
        );
      }
    });

    socket.on('disconnect', () => {
      deps.metrics?.socketConnections.dec();
      const wasSharing = isSharing;
      isSharing = false;
      logger.debug({ user: hashUserId(user.sub), wasSharing }, 'socket disconnected');

      const pendingBeforeUnregister: Array<Promise<unknown>> = [registerPromise];
      if (inFlightHeartbeat) pendingBeforeUnregister.push(inFlightHeartbeat);

      void Promise.allSettled(pendingBeforeUnregister).then(() => {
        const unregisterPromise = socket.data.presenceRegistered
          ? presence.unregisterSocket(user.sub, socket.id, now()).catch((err: unknown) => {
              logger.warn(
                {
                  user: hashUserId(user.sub),
                  err: err instanceof Error ? err.message : String(err),
                },
                'could not unregister presence socket',
              );
              return 0;
            })
          : Promise.resolve(0);

        void unregisterPromise.then(() => {
          if (!wasSharing || stopped) return;
          // Plan 05 / test 7: wait `disconnectGraceMs` (5 s); if the user reloaded or still has
          // another tab open on any gateway pod, `presence:sockets:<sub>` > 0 so no offline fires.
          const timer = setTimeout(() => {
            graceTimers.delete(timer);
            if (stopped) return;
            void (async () => {
              try {
                const remaining = await presence.getSocketCount(user.sub, now());
                if (remaining === 0) {
                  await publishOffline(user.sub, 'disconnected');
                }
              } catch (err) {
                logger.error(
                  {
                    user: hashUserId(user.sub),
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'disconnect grace check failed',
                );
              }
            })();
          }, disconnectGraceMs);
          timer.unref();
          graceTimers.add(timer);
        });
      });
    });
  });

  // Sessions can end while a socket is idle (8 h limit, logout elsewhere, Redis flush).
  // `peek` is used on purpose: the sweep must not keep idle sessions alive.
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void (async () => {
      try {
        const bySession = new Map<string, GatewaySocket[]>();
        for (const socket of io.sockets.sockets.values()) {
          const list = bySession.get(socket.data.sessionId) ?? [];
          list.push(socket);
          bySession.set(socket.data.sessionId, list);
        }
        for (const [sessionId, sockets] of bySession) {
          if (!(await store.peek(sessionId))) sockets.forEach(expire);
        }
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'sweep failed');
      } finally {
        sweeping = false;
      }
    })();
  }, deps.sweepIntervalMs);
  sweep.unref();

  // Refresh live socket leases in `presence:sockets:<sub>` in pipelined batches (#6) so
  // long-lived tabs never expire out of Redis while connected, crashed pods' dead socket IDs
  // expire within ~60 s, and sockets that disconnect mid-pass are never left behind (#7).
  let heartbeating = false;
  const socketHeartbeat = setInterval(() => {
    if (heartbeating || stopped) return;
    heartbeating = true;
    const pass = (async () => {
      try {
        const ts = now();
        const batch = [...io.sockets.sockets.values()].filter((s) => s.connected);
        if (batch.length === 0) return;

        const entries = batch.map((s) => ({ userId: s.data.user.sub, socketId: s.id }));
        let results: boolean[];
        try {
          results = await presence.refreshSockets(entries, ts);
        } catch (err) {
          logger.warn(
            {
              count: batch.length,
              err: err instanceof Error ? err.message : String(err),
            },
            'could not refresh presence socket leases',
          );
          return;
        }

        const disconnectedDuringPass: GatewaySocket[] = [];
        for (let i = 0; i < batch.length; i += 1) {
          const socket = batch[i]!;
          if (!results[i]) {
            logger.warn(
              { user: hashUserId(socket.data.user.sub) },
              'could not refresh presence socket lease',
            );
            continue;
          }
          if (socket.connected) {
            socket.data.presenceRegistered = true;
          } else {
            // Mid-heartbeat disconnect race (#7): socket disconnected while refreshSockets was
            // in flight; remove the just-refreshed lease immediately so it cannot linger in Redis.
            disconnectedDuringPass.push(socket);
          }
        }

        for (const socket of disconnectedDuringPass) {
          await presence.unregisterSocket(socket.data.user.sub, socket.id, now()).catch(() => {});
        }
      } finally {
        inFlightHeartbeat = null;
        heartbeating = false;
      }
    })();
    inFlightHeartbeat = pass;
    void pass;
  }, socketHeartbeatIntervalMs);
  socketHeartbeat.unref();

  return {
    io,
    endSession: (roomId) => {
      // Intentionally NOT `.local` (#11): when the Socket.IO Redis adapter is enabled, logout /
      // session expiry reaches sockets connected to OTHER gateway pods immediately via Redis.
      const room = `sid:${roomId}`;
      io.to(room).emit('auth:expired', {});
      io.in(room).disconnectSockets(true);
    },
    stop: () => {
      stopped = true;
      clearInterval(sweep);
      clearInterval(socketHeartbeat);
      for (const timer of graceTimers) clearTimeout(timer);
      graceTimers.clear();
    },
  };
}
