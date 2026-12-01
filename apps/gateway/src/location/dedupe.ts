import type { Redis } from 'ioredis';

/**
 * - `claimed`: you are first. Go ahead and produce, then call `complete` (or `release` on failure).
 * - `pending`: another attempt with this id is still being produced. Its outcome is not known yet.
 * - `done`: an earlier attempt was produced to Kafka. This one is a true duplicate.
 */
export type ClaimResult = 'claimed' | 'pending' | 'done';

/**
 * Remembers recently seen eventIds so a retried update is accepted only once.
 * Ids are scoped per user, so one user can never block (or probe) another user's ids.
 * `claim` is atomic: exactly one caller gets `claimed` for a given (user, eventId).
 */
export interface DedupeStore {
  claim(userId: string, eventId: string): Promise<ClaimResult>;
  /** The update reached Kafka: remember it for the full TTL. */
  complete(userId: string, eventId: string): Promise<void>;
  /** The update was NOT produced: forget the id so a retry can succeed. */
  release(userId: string, eventId: string): Promise<void>;
}

const PENDING = 'pending';
const DONE = 'done';

export class RedisDedupeStore implements DedupeStore {
  constructor(
    private readonly redis: Redis,
    /** How long a finished id is remembered. */
    private readonly ttlSec: number,
    /**
     * How long a claim may stay "pending". Short on purpose: if the pod dies mid-publish nobody
     * calls `complete` or `release`, and the client's retry should only be told "try again"
     * for a few seconds, not for the whole TTL.
     */
    private readonly pendingTtlSec = 30,
    private readonly keyPrefix = 'loc:dedupe:',
  ) {}

  private key(userId: string, eventId: string): string {
    return `${this.keyPrefix}${userId}:${eventId}`;
  }

  async claim(userId: string, eventId: string): Promise<ClaimResult> {
    const key = this.key(userId, eventId);
    // SET key pending NX EX ttl -> "OK" for the first caller, null for everyone after
    const res = await this.redis.set(key, PENDING, 'EX', this.pendingTtlSec, 'NX');
    if (res === 'OK') return 'claimed';
    const state = await this.redis.get(key);
    // null: the key expired or was released between the two calls. Not safe to guess "done",
    // so report "pending": the client retries and claims it properly.
    return state === DONE ? 'done' : 'pending';
  }

  async complete(userId: string, eventId: string): Promise<void> {
    await this.redis.set(this.key(userId, eventId), DONE, 'EX', this.ttlSec);
  }

  async release(userId: string, eventId: string): Promise<void> {
    await this.redis.del(this.key(userId, eventId));
  }
}

export class InMemoryDedupeStore implements DedupeStore {
  private readonly seen = new Map<string, 'pending' | 'done'>();

  async claim(userId: string, eventId: string): Promise<ClaimResult> {
    const key = `${userId}:${eventId}`;
    const state = this.seen.get(key);
    if (state === undefined) {
      this.seen.set(key, PENDING);
      return 'claimed';
    }
    return state;
  }

  async complete(userId: string, eventId: string): Promise<void> {
    this.seen.set(`${userId}:${eventId}`, DONE);
  }

  async release(userId: string, eventId: string): Promise<void> {
    this.seen.delete(`${userId}:${eventId}`);
  }
}
