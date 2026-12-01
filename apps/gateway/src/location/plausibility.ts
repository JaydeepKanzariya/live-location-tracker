import { haversineMeters } from '@llt/contracts';
import type { Redis } from 'ioredis';
import { z } from 'zod';

export interface LastAcceptedPosition {
  lat: number;
  lng: number;
  receivedAt: number;
}

const LastAcceptedPositionSchema = z.strictObject({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  receivedAt: z.number().int().nonnegative(),
});

/**
 * Stores each user's previous accepted position (`loc:last:<sub>`, 60 s TTL) so the gateway
 * can reject impossible teleports before they ever enter Kafka.
 *
 * NOTE: `sharing:stop` intentionally does NOT clear `loc:last:<sub>`, otherwise a client could
 * bypass the speed check by emitting `sharing:stop` right before teleporting. Only right-to-erasure
 * (`DELETE /api/locations/history`) clears it explicitly.
 */
export interface PlausibilityStore {
  getLast(userId: string): Promise<LastAcceptedPosition | null>;
  setLast(userId: string, position: LastAcceptedPosition): Promise<void>;
  clearLast(userId: string): Promise<void>;
}

/**
 * Checks whether moving from `previous` to `next` is physically plausible.
 *
 * - Uses server time (`receivedAt`), never the client clock (`occurredAt`).
 * - Clamps the elapsed denominator to at least 1 s (`LOCATION_MIN_INTERVAL_MS`): if two mobile
 *   packets arrive back-to-back within a few milliseconds due to radio coalescing, we avoid
 *   dividing small GPS jitter by ~0 s while still rejecting jumps > `maxSpeedMps * 1 s` (300 m).
 */
export function isPlausibleMove(
  previous: LastAcceptedPosition | null,
  next: LastAcceptedPosition,
  maxSpeedMps: number,
): boolean {
  if (!previous) return true;
  const distanceM = haversineMeters(previous, next);
  const elapsedSec = Math.max(1, (next.receivedAt - previous.receivedAt) / 1000);
  const impliedSpeedMps = distanceM / elapsedSec;
  return impliedSpeedMps <= maxSpeedMps;
}

export class RedisPlausibilityStore implements PlausibilityStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSec = 60,
    private readonly keyPrefix = 'loc:last:',
  ) {}

  private key(userId: string): string {
    return `${this.keyPrefix}${userId}`;
  }

  async getLast(userId: string): Promise<LastAcceptedPosition | null> {
    const raw = await this.redis.get(this.key(userId));
    if (!raw) return null;
    try {
      const parsed = LastAcceptedPositionSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async setLast(userId: string, position: LastAcceptedPosition): Promise<void> {
    await this.redis.set(this.key(userId), JSON.stringify(position), 'EX', this.ttlSec);
  }

  async clearLast(userId: string): Promise<void> {
    await this.redis.del(this.key(userId));
  }
}

export class InMemoryPlausibilityStore implements PlausibilityStore {
  private readonly store = new Map<string, LastAcceptedPosition>();

  async getLast(userId: string): Promise<LastAcceptedPosition | null> {
    return this.store.get(userId) ?? null;
  }

  async setLast(userId: string, position: LastAcceptedPosition): Promise<void> {
    this.store.set(userId, position);
  }

  async clearLast(userId: string): Promise<void> {
    this.store.delete(userId);
  }
}
