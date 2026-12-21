import { PresenceEntrySchema, type PresenceEntry } from '@llt/contracts';
import type { Redis } from 'ioredis';

const PRESENCE_LAST_SEEN_KEY = 'presence:lastseen';
const PRESENCE_GEO_KEY = 'presence:geo';
const PRESENCE_USER_PREFIX = 'presence:user:';
const PRESENCE_OFFLINE_PREFIX = 'presence:offline:';
const PRESENCE_SOCKETS_PREFIX = 'presence:sockets:';

/** Offline tombstone TTL, matching `presence-projector` (above any plausible Kafka lag). */
export const OFFLINE_TOMBSTONE_TTL_SEC = 120;

// Removes the user from live presence AND writes the `presence:offline:<sub>` tombstone, so the
// projector's UPSERT guard rejects lagging pre-erase `location-updates` (right-to-erasure).
const CLEAR_PRESENCE_SCRIPT = `
redis.call('ZREM', KEYS[3], ARGV[1])
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
local offlineTs = tonumber(ARGV[2])
local existing = tonumber(redis.call('GET', KEYS[4]))
if existing == nil or offlineTs >= existing then
  redis.call('SET', KEYS[4], tostring(offlineTs), 'EX', tonumber(ARGV[3]))
end
return 1
`;

/** Default per-socket lease TTL (60 s), refreshed by the gateway heartbeat while connected. */
export const DEFAULT_SOCKETS_TTL_MS = 60_000;

// Atomically prune expired socket IDs, add/refresh this socketId's expiry score, and set key TTL.
const REGISTER_SOCKET_SCRIPT = `
local socketId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local expiresAt = tonumber(ARGV[3])
local ttlSec = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
redis.call('ZADD', KEYS[1], expiresAt, socketId)
redis.call('EXPIRE', KEYS[1], ttlSec)
return redis.call('ZCARD', KEYS[1])
`;

// Atomically remove only this socketId, prune expired entries, delete key if empty, and return count.
const UNREGISTER_SOCKET_SCRIPT = `
local socketId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local ttlSec = tonumber(ARGV[3])
redis.call('ZREM', KEYS[1], socketId)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
local count = redis.call('ZCARD', KEYS[1])
if count == 0 then
  redis.call('DEL', KEYS[1])
else
  redis.call('EXPIRE', KEYS[1], ttlSec)
end
return count
`;

// Atomically prune expired socket IDs and return active count.
const COUNT_SOCKETS_SCRIPT = `
local nowMs = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
local count = redis.call('ZCARD', KEYS[1])
if count == 0 then
  redis.call('DEL', KEYS[1])
end
return count
`;

export interface SocketLeaseEntry {
  userId: string;
  socketId: string;
}

export interface GatewayPresenceStore {
  /** Reads all non-stale live users across the cluster for `presence:snapshot` on connect. */
  getSnapshot(nowMs: number, staleAfterMs: number): Promise<PresenceEntry[]>;
  /** Registers or refreshes a live socket member in `presence:sockets:<sub>` with expiry. */
  registerSocket(userId: string, socketId: string, nowMs?: number): Promise<number>;
  /**
   * Batches socket-lease heartbeat refreshes into Redis pipelines (#6) so thousands of sockets
   * refresh in a handful of round trips instead of one RTT per socket.
   * Returns a boolean per entry indicating whether that refresh succeeded.
   */
  refreshSockets(entries: ReadonlyArray<SocketLeaseEntry>, nowMs?: number): Promise<boolean[]>;
  /** Removes a specific socket member from `presence:sockets:<sub>` and returns active count. */
  unregisterSocket(userId: string, socketId: string, nowMs?: number): Promise<number>;
  /** Prunes expired socket members and returns the active socket count across all pods. */
  getSocketCount(userId: string, nowMs?: number): Promise<number>;
  /**
   * Right-to-erasure: clears `presence:user:<sub>`, the `presence:geo` member and the
   * `presence:lastseen` member, and writes the `presence:offline:<sub>` tombstone at `offlineAtMs`.
   */
  clearPresence(userId: string, offlineAtMs: number): Promise<void>;
}

function parseNullableNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function hashToPresenceEntry(hash: Record<string, string>): PresenceEntry | null {
  if (!hash['userId'] || !hash['eventId']) return null;
  const candidate = {
    userId: hash['userId'],
    displayName: hash['displayName'] ?? hash['userId'],
    lat: Number(hash['lat']),
    lng: Number(hash['lng']),
    accuracyM: parseNullableNumber(hash['accuracyM']),
    headingDeg: parseNullableNumber(hash['headingDeg']),
    speedMps: parseNullableNumber(hash['speedMps']),
    occurredAt: Number(hash['occurredAt']),
    receivedAt: Number(hash['receivedAt']),
    eventId: hash['eventId'],
    source: hash['source'] ?? 'gps',
    ...(hash['partition'] ? { partition: Number(hash['partition']) } : {}),
    ...(hash['offset'] ? { offset: hash['offset'] } : {}),
  };
  const parsed = PresenceEntrySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export class RedisGatewayPresenceStore implements GatewayPresenceStore {
  constructor(
    private readonly redis: Redis,
    private readonly socketsTtlMs = DEFAULT_SOCKETS_TTL_MS,
  ) {}

  async getSnapshot(nowMs: number, staleAfterMs: number): Promise<PresenceEntry[]> {
    const minScore = nowMs - staleAfterMs;
    const userIds = await this.redis.zrangebyscore(PRESENCE_LAST_SEEN_KEY, minScore, '+inf');
    if (userIds.length === 0) return [];

    const pipeline = this.redis.pipeline();
    for (const userId of userIds) {
      pipeline.hgetall(`${PRESENCE_USER_PREFIX}${userId}`);
    }
    const results = await pipeline.exec();
    if (!results) return [];

    const entries: PresenceEntry[] = [];
    for (const [err, raw] of results) {
      if (err || !raw || typeof raw !== 'object') continue;
      const entry = hashToPresenceEntry(raw as Record<string, string>);
      if (entry && nowMs - entry.receivedAt <= staleAfterMs) {
        entries.push(entry);
      }
    }
    return entries;
  }

  async registerSocket(userId: string, socketId: string, nowMs = Date.now()): Promise<number> {
    const key = `${PRESENCE_SOCKETS_PREFIX}${userId}`;
    const ttlSec = Math.max(1, Math.ceil(this.socketsTtlMs / 1_000));
    const count = (await this.redis.eval(
      REGISTER_SOCKET_SCRIPT,
      1,
      key,
      socketId,
      String(nowMs),
      String(nowMs + this.socketsTtlMs),
      String(ttlSec),
    )) as number;
    return count;
  }

  async refreshSockets(
    entries: ReadonlyArray<SocketLeaseEntry>,
    nowMs = Date.now(),
  ): Promise<boolean[]> {
    if (entries.length === 0) return [];
    const CHUNK_SIZE = 200;
    const ttlSec = Math.max(1, Math.ceil(this.socketsTtlMs / 1_000));
    const expiresAt = String(nowMs + this.socketsTtlMs);
    const nowStr = String(nowMs);
    const ttlStr = String(ttlSec);
    const ok = new Array<boolean>(entries.length).fill(false);

    for (let offset = 0; offset < entries.length; offset += CHUNK_SIZE) {
      const slice = entries.slice(offset, offset + CHUNK_SIZE);
      const pipeline = this.redis.pipeline();
      for (const entry of slice) {
        pipeline.eval(
          REGISTER_SOCKET_SCRIPT,
          1,
          `${PRESENCE_SOCKETS_PREFIX}${entry.userId}`,
          entry.socketId,
          nowStr,
          expiresAt,
          ttlStr,
        );
      }
      const results = await pipeline.exec();
      if (!results) continue;
      for (let i = 0; i < results.length; i += 1) {
        const pair = results[i];
        ok[offset + i] = Boolean(pair && !pair[0]);
      }
    }
    return ok;
  }

  async unregisterSocket(userId: string, socketId: string, nowMs = Date.now()): Promise<number> {
    const key = `${PRESENCE_SOCKETS_PREFIX}${userId}`;
    const ttlSec = Math.max(1, Math.ceil(this.socketsTtlMs / 1_000));
    const remaining = (await this.redis.eval(
      UNREGISTER_SOCKET_SCRIPT,
      1,
      key,
      socketId,
      String(nowMs),
      String(ttlSec),
    )) as number;
    return remaining;
  }

  async clearPresence(userId: string, offlineAtMs: number): Promise<void> {
    await this.redis.eval(
      CLEAR_PRESENCE_SCRIPT,
      4,
      PRESENCE_GEO_KEY,
      `${PRESENCE_USER_PREFIX}${userId}`,
      PRESENCE_LAST_SEEN_KEY,
      `${PRESENCE_OFFLINE_PREFIX}${userId}`,
      userId,
      String(offlineAtMs),
      String(OFFLINE_TOMBSTONE_TTL_SEC),
    );
  }

  async getSocketCount(userId: string, nowMs = Date.now()): Promise<number> {
    const key = `${PRESENCE_SOCKETS_PREFIX}${userId}`;
    const count = (await this.redis.eval(COUNT_SOCKETS_SCRIPT, 1, key, String(nowMs))) as number;
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  }
}

export class InMemoryGatewayPresenceStore implements GatewayPresenceStore {
  readonly snapshotEntries = new Map<string, PresenceEntry>();
  readonly offlineTombstones = new Map<string, number>();
  private readonly socketsByUser = new Map<string, Map<string, number>>();

  constructor(private readonly socketsTtlMs = DEFAULT_SOCKETS_TTL_MS) {}

  async clearPresence(userId: string, offlineAtMs: number): Promise<void> {
    this.snapshotEntries.delete(userId);
    const prev = this.offlineTombstones.get(userId);
    if (prev === undefined || offlineAtMs >= prev) this.offlineTombstones.set(userId, offlineAtMs);
  }

  private prune(userId: string, nowMs: number): Map<string, number> | undefined {
    const members = this.socketsByUser.get(userId);
    if (!members) return undefined;
    for (const [sid, expiresAt] of members) {
      if (expiresAt <= nowMs) members.delete(sid);
    }
    if (members.size === 0) {
      this.socketsByUser.delete(userId);
      return undefined;
    }
    return members;
  }

  async getSnapshot(nowMs: number, staleAfterMs: number): Promise<PresenceEntry[]> {
    const out: PresenceEntry[] = [];
    for (const entry of this.snapshotEntries.values()) {
      if (nowMs - entry.receivedAt <= staleAfterMs) {
        out.push(entry);
      }
    }
    return out;
  }

  async registerSocket(userId: string, socketId: string, nowMs = Date.now()): Promise<number> {
    const members = this.prune(userId, nowMs) ?? new Map<string, number>();
    members.set(socketId, nowMs + this.socketsTtlMs);
    this.socketsByUser.set(userId, members);
    return members.size;
  }

  async refreshSockets(
    entries: ReadonlyArray<SocketLeaseEntry>,
    nowMs = Date.now(),
  ): Promise<boolean[]> {
    const ok: boolean[] = [];
    for (const entry of entries) {
      await this.registerSocket(entry.userId, entry.socketId, nowMs);
      ok.push(true);
    }
    return ok;
  }

  async unregisterSocket(userId: string, socketId: string, nowMs = Date.now()): Promise<number> {
    const members = this.prune(userId, nowMs);
    if (!members) return 0;
    members.delete(socketId);
    if (members.size === 0) {
      this.socketsByUser.delete(userId);
      return 0;
    }
    return members.size;
  }

  async getSocketCount(userId: string, nowMs = Date.now()): Promise<number> {
    return this.prune(userId, nowMs)?.size ?? 0;
  }
}
