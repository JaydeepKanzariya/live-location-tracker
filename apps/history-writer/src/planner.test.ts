import type { LocationUpdatedEvent } from '@llt/contracts';
import { describe, expect, it } from 'vitest';
import { planBatchWrites, type KeptPoint, type ValidatedBatchItem } from './planner.js';

const BASE_TS = 1_800_000_000_000;

function item(
  overrides: Partial<{
    userId: string;
    lat: number;
    lng: number;
    receivedAt: number;
    eventId: string;
    offset: string;
  }> = {},
): ValidatedBatchItem {
  const event: LocationUpdatedEvent = {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: overrides.eventId ?? crypto.randomUUID(),
    occurredAt: (overrides.receivedAt ?? BASE_TS) - 50,
    receivedAt: overrides.receivedAt ?? BASE_TS,
    userId: overrides.userId ?? 'alice',
    displayName: 'Alice',
    position: {
      lat: overrides.lat ?? 23.0225,
      lng: overrides.lng ?? 72.5714,
      accuracyM: 8,
      headingDeg: null,
      speedMps: null,
    },
    source: 'gps',
  };
  return { event, partition: 0, offset: overrides.offset ?? '0' };
}

describe('planBatchWrites', () => {
  const opts = { minDistanceM: 10, minIntervalMs: 30_000 };

  it('keeps the first point, skips stationary updates < 30 s, and collapses latestRows to one per user', () => {
    const lastKept = new Map<string, KeptPoint>();
    const plan = planBatchWrites(
      [
        item({ receivedAt: BASE_TS, offset: '0' }),
        item({ receivedAt: BASE_TS + 3_000, lat: 23.02251, offset: '1' }), // ~1.1 m, 3 s -> skip
        item({ receivedAt: BASE_TS + 6_000, lat: 23.02252, offset: '2' }), // ~2.2 m, 6 s -> skip
      ],
      lastKept,
      opts,
    );

    expect(plan.historyRows).toHaveLength(1);
    expect(plan.skippedDownsampled).toBe(2);
    expect(plan.latestRows).toHaveLength(1);
    expect(plan.latestRows[0]?.receivedAtMs).toBe(BASE_TS + 6_000);
    // Input map must never be mutated before DB COMMIT.
    expect(lastKept.size).toBe(0);
  });

  it('keeps a stationary point once >= 30 s has elapsed', () => {
    const plan = planBatchWrites(
      [
        item({ receivedAt: BASE_TS, offset: '0' }),
        item({ receivedAt: BASE_TS + 29_999, offset: '1' }),
        item({ receivedAt: BASE_TS + 30_000, offset: '2' }),
      ],
      new Map(),
      opts,
    );
    expect(plan.historyRows).toHaveLength(2);
    expect(plan.historyRows.map((r) => r.kafkaOffset)).toEqual([0n, 2n]);
  });

  it('keeps a point immediately when the user moved >= 10 m', () => {
    // ~0.0001 deg latitude is ~11.1 m (> 10 m)
    const plan = planBatchWrites(
      [
        item({ receivedAt: BASE_TS, lat: 23.0225, offset: '0' }),
        item({ receivedAt: BASE_TS + 3_000, lat: 23.02261, offset: '1' }),
      ],
      new Map(),
      opts,
    );
    expect(plan.historyRows).toHaveLength(2);
  });

  it('ignores out-of-order older receivedAt for both history and latestRows (plan test 4)', () => {
    const plan = planBatchWrites(
      [
        item({ receivedAt: BASE_TS + 10_000, lat: 23.03, offset: '0' }),
        item({ receivedAt: BASE_TS + 5_000, lat: 23.01, offset: '1' }), // older, >2 km away!
      ],
      new Map(),
      opts,
    );
    expect(plan.historyRows).toHaveLength(1);
    expect(plan.skippedOutOfOrder).toBe(1);
    expect(plan.latestRows[0]?.lat).toBe(23.03);
    expect(plan.latestRows[0]?.receivedAtMs).toBe(BASE_TS + 10_000);
  });
});
