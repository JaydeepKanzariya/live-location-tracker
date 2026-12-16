import type { PresenceEntry } from '@llt/contracts';
import type { Redis } from 'ioredis';

export const PRESENCE_KEYS = {
  GEO: 'presence:geo',
  LAST_SEEN: 'presence:lastseen',
  USER_PREFIX: 'presence:user:',
  OFFLINE_PREFIX: 'presence:offline:',
  SWEEP_LOCK: 'presence:stale-sweep:lock',
} as const;

/** Default offline tombstone TTL (2 min): comfortably above plausible Kafka lag so in-flight
 *  `location-updates` from before stop/disconnect cannot resurrect a ghost marker. */
export const DEFAULT_OFFLINE_TOMBSTONE_TTL_SEC = 120;

export interface StaleUser {
  userId: string;
  lastSeenAt: number;
}

export interface PresenceProjectionStore {
  /**
   * Atomically updates GEO, per-user hash (with TTL), and last-seen sorted set ONLY when
   * `entry.receivedAt >= current receivedAt` and `entry.receivedAt > offlineAt` tombstone.
   * Returns `true` if applied, `false` if ignored as out-of-order or pre-offline.
   */
  upsertLocation(entry: PresenceEntry, userTtlSec: number): Promise<boolean>;
  /**
   * Removes user from GEO, hash, and last-seen ONLY if no newer location (`receivedAt > asOfMs`)
   * has arrived since the offline/stale timestamp, and writes a short-lived offline tombstone
   * holding `asOfMs` so in-flight older `location-updates` cannot resurrect the user.
   */
  removeIfNotNewer(userId: string, asOfMs: number, tombstoneTtlSec?: number): Promise<boolean>;
  /**
   * Read-only lookup of every user whose last-seen timestamp is `<= cutoffMs`.
   * Callers MUST publish `presence.stale` to Kafka BEFORE calling `removeIfNotNewer`, so a
   * transient Kafka failure leaves unpublished stale users in Redis for the next sweep.
   */
  findStaleUsers(cutoffMs: number): Promise<StaleUser[]>;
  /**
   * Acquires or renews the cluster-wide stale-sweep leader lease (`SET NX PX`, #8) so only one
   * `presence-projector` replica sweeps `presence:lastseen` at a time.
   */
  acquireSweepLock(ownerId: string, ttlMs: number): Promise<boolean>;
  /** Releases the leader lease strictly if still owned by `ownerId` (compare-and-delete). */
  releaseSweepLock(ownerId: string): Promise<void>;
}

const UPSERT_SCRIPT = `
local incomingTs = tonumber(ARGV[8])
local offlineTs = tonumber(redis.call('GET', KEYS[4]))
if offlineTs ~= nil and incomingTs <= offlineTs then
  return 0
end
local currentTs = tonumber(redis.call('HGET', KEYS[2], 'receivedAt'))
if currentTs ~= nil and incomingTs < currentTs then
  return 0
end
if offlineTs ~= nil then
  redis.call('DEL', KEYS[4])
end
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[1], ARGV[3])
redis.call('HSET', KEYS[2],
  'userId', ARGV[3],
  'displayName', ARGV[4],
  'lat', ARGV[1],
  'lng', ARGV[2],
  'accuracyM', ARGV[5],
  'headingDeg', ARGV[6],
  'speedMps', ARGV[7],
  'receivedAt', ARGV[8],
  'occurredAt', ARGV[9],
  'eventId', ARGV[10],
  'source', ARGV[11],
  'partition', ARGV[12],
  'offset', ARGV[13]
)
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[14]))
redis.call('ZADD', KEYS[3], incomingTs, ARGV[3])
return 1
`;

const REMOVE_IF_NOT_NEWER_SCRIPT = `
local currentTs = tonumber(redis.call('HGET', KEYS[2], 'receivedAt'))
local offlineTs = tonumber(ARGV[2])
if currentTs ~= nil and currentTs > offlineTs then
  return 0
end
local existingOffline = tonumber(redis.call('GET', KEYS[4]))
if existingOffline == nil or offlineTs >= existingOffline then
  redis.call('SET', KEYS[4], tostring(offlineTs), 'EX', tonumber(ARGV[3]))
end
local removedLast = redis.call('ZREM', KEYS[3], ARGV[1])
local removedGeo = redis.call('ZREM', KEYS[1], ARGV[1])
local removedHash = redis.call('DEL', KEYS[2])
if removedLast > 0 or removedGeo > 0 or removedHash > 0 then
  return 1
end
return 0
`;

const ACQUIRE_SWEEP_LOCK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
  return 1
end
if current == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
  return 1
end
return 0
`;

const RELEASE_SWEEP_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function encodeNullable(value: number | string | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

export class RedisPresenceProjectionStore implements PresenceProjectionStore {
  constructor(
    private readonly redis: Redis,
    private readonly defaultTombstoneTtlSec = DEFAULT_OFFLINE_TOMBSTONE_TTL_SEC,
    private readonly sweepLockKey: string = PRESENCE_KEYS.SWEEP_LOCK,
  ) {}

  async upsertLocation(entry: PresenceEntry, userTtlSec: number): Promise<boolean> {
    const applied = (await this.redis.eval(
      UPSERT_SCRIPT,
      4,
      PRESENCE_KEYS.GEO,
      `${PRESENCE_KEYS.USER_PREFIX}${entry.userId}`,
      PRESENCE_KEYS.LAST_SEEN,
      `${PRESENCE_KEYS.OFFLINE_PREFIX}${entry.userId}`,
      String(entry.lat),
      String(entry.lng),
      entry.userId,
      entry.displayName,
      encodeNullable(entry.accuracyM),
      encodeNullable(entry.headingDeg),
      encodeNullable(entry.speedMps),
      String(entry.receivedAt),
      String(entry.occurredAt),
      entry.eventId,
      entry.source,
      encodeNullable(entry.partition),
      encodeNullable(entry.offset),
      String(userTtlSec),
    )) as number;
    return applied === 1;
  }

  async removeIfNotNewer(
    userId: string,
    asOfMs: number,
    tombstoneTtlSec = this.defaultTombstoneTtlSec,
  ): Promise<boolean> {
    const removed = (await this.redis.eval(
      REMOVE_IF_NOT_NEWER_SCRIPT,
      4,
      PRESENCE_KEYS.GEO,
      `${PRESENCE_KEYS.USER_PREFIX}${userId}`,
      PRESENCE_KEYS.LAST_SEEN,
      `${PRESENCE_KEYS.OFFLINE_PREFIX}${userId}`,
      userId,
      String(asOfMs),
      String(tombstoneTtlSec),
    )) as number;
    return removed === 1;
  }

  async findStaleUsers(cutoffMs: number): Promise<StaleUser[]> {
    const flat = await this.redis.zrangebyscore(
      PRESENCE_KEYS.LAST_SEEN,
      '-inf',
      String(cutoffMs),
      'WITHSCORES',
    );
    const stale: StaleUser[] = [];
    for (let i = 0; i < flat.length; i += 2) {
      const userId = flat[i];
      const score = flat[i + 1];
      if (userId !== undefined && score !== undefined) {
        stale.push({ userId, lastSeenAt: Math.floor(Number(score)) });
      }
    }
    return stale;
  }

  async acquireSweepLock(ownerId: string, ttlMs: number): Promise<boolean> {
    const acquired = (await this.redis.eval(
      ACQUIRE_SWEEP_LOCK_SCRIPT,
      1,
      this.sweepLockKey,
      ownerId,
      String(Math.max(1, Math.floor(ttlMs))),
    )) as number;
    return acquired === 1;
  }

  async releaseSweepLock(ownerId: string): Promise<void> {
    await this.redis.eval(RELEASE_SWEEP_LOCK_SCRIPT, 1, this.sweepLockKey, ownerId);
  }
}

export class InMemoryPresenceProjectionStore implements PresenceProjectionStore {
  readonly entries = new Map<string, PresenceEntry>();
  readonly offlineTombstones = new Map<string, number>();
  private sweepLock: { ownerId: string; expiresAt: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  async upsertLocation(entry: PresenceEntry, _userTtlSec: number): Promise<boolean> {
    const offlineAt = this.offlineTombstones.get(entry.userId);
    if (offlineAt !== undefined && entry.receivedAt <= offlineAt) {
      return false;
    }
    const existing = this.entries.get(entry.userId);
    if (existing && entry.receivedAt < existing.receivedAt) {
      return false;
    }
    if (offlineAt !== undefined) {
      this.offlineTombstones.delete(entry.userId);
    }
    this.entries.set(entry.userId, entry);
    return true;
  }

  async removeIfNotNewer(
    userId: string,
    asOfMs: number,
    _tombstoneTtlSec?: number,
  ): Promise<boolean> {
    const existing = this.entries.get(userId);
    if (existing && existing.receivedAt > asOfMs) return false;
    const prevOffline = this.offlineTombstones.get(userId);
    if (prevOffline === undefined || asOfMs >= prevOffline) {
      this.offlineTombstones.set(userId, asOfMs);
    }
    if (!existing) return false;
    this.entries.delete(userId);
    return true;
  }

  async findStaleUsers(cutoffMs: number): Promise<StaleUser[]> {
    const stale: StaleUser[] = [];
    for (const [userId, entry] of this.entries) {
      if (entry.receivedAt <= cutoffMs) {
        stale.push({ userId, lastSeenAt: entry.receivedAt });
      }
    }
    return stale;
  }

  async acquireSweepLock(ownerId: string, ttlMs: number): Promise<boolean> {
    const currentNow = this.now();
    if (this.sweepLock && this.sweepLock.expiresAt <= currentNow) {
      this.sweepLock = null;
    }
    if (!this.sweepLock || this.sweepLock.ownerId === ownerId) {
      this.sweepLock = { ownerId, expiresAt: currentNow + ttlMs };
      return true;
    }
    return false;
  }

  async releaseSweepLock(ownerId: string): Promise<void> {
    if (this.sweepLock?.ownerId === ownerId) {
      this.sweepLock = null;
    }
  }
}
