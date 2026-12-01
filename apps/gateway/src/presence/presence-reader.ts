import { PresenceEntrySchema, type PresenceEntry } from '@llt/contracts';
import type { Redis } from 'ioredis';

const PRESENCE_LAST_SEEN_KEY = 'presence:lastseen';
const PRESENCE_USER_PREFIX = 'presence:user:';
const PRESENCE_SOCKETS_PREFIX = 'presence:sockets:';

// Decrement socket counter atomically and clamp at 0 (deleting the key when no sockets remain).
const DECR_SOCKETS_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
local nextVal = current - 1
redis.call('SET', KEYS[1], tostring(nextVal), 'EX', tonumber(ARGV[1]))
return nextVal
`;

export interface GatewayPresenceStore {
  /** Reads all non-stale live users across the cluster for `presence:snapshot` on connect. */
  getSnapshot(nowMs: number, staleAfterMs: number): Promise<PresenceEntry[]>;
  /** Tracks how many open sockets a user currently holds across all gateway pods. */
  incrementSockets(userId: string): Promise<number>;
  decrementSockets(userId: string): Promise<number>;
  getSocketCount(userId: string): Promise<number>;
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
    private readonly socketsTtlSec = 3_600,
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

  async incrementSockets(userId: string): Promise<number> {
    const key = `${PRESENCE_SOCKETS_PREFIX}${userId}`;
    const res = await this.redis.multi().incr(key).expire(key, this.socketsTtlSec).exec();
    const count = res?.[0]?.[1];
    return typeof count === 'number' ? count : 1;
  }

  async decrementSockets(userId: string): Promise<number> {
    const key = `${PRESENCE_SOCKETS_PREFIX}${userId}`;
    const remaining = (await this.redis.eval(
      DECR_SOCKETS_SCRIPT,
      1,
      key,
      String(this.socketsTtlSec),
    )) as number;
    return remaining;
  }

  async getSocketCount(userId: string): Promise<number> {
    const raw = await this.redis.get(`${PRESENCE_SOCKETS_PREFIX}${userId}`);
    if (!raw) return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
}

export class InMemoryGatewayPresenceStore implements GatewayPresenceStore {
  readonly snapshotEntries = new Map<string, PresenceEntry>();
  private readonly socketCounts = new Map<string, number>();

  async getSnapshot(nowMs: number, staleAfterMs: number): Promise<PresenceEntry[]> {
    const out: PresenceEntry[] = [];
    for (const entry of this.snapshotEntries.values()) {
      if (nowMs - entry.receivedAt <= staleAfterMs) {
        out.push(entry);
      }
    }
    return out;
  }

  async incrementSockets(userId: string): Promise<number> {
    const next = (this.socketCounts.get(userId) ?? 0) + 1;
    this.socketCounts.set(userId, next);
    return next;
  }

  async decrementSockets(userId: string): Promise<number> {
    const next = Math.max(0, (this.socketCounts.get(userId) ?? 0) - 1);
    if (next === 0) this.socketCounts.delete(userId);
    else this.socketCounts.set(userId, next);
    return next;
  }

  async getSocketCount(userId: string): Promise<number> {
    return this.socketCounts.get(userId) ?? 0;
  }
}
