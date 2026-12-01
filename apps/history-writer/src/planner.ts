import { haversineMeters, type LocationUpdatedEvent } from '@llt/contracts';

export interface KeptPoint {
  lat: number;
  lng: number;
  receivedAt: number;
  eventId: string;
}

export interface ValidatedBatchItem {
  event: LocationUpdatedEvent;
  partition: number;
  offset: string;
}

export interface HistoryRow {
  recordedAt: Date;
  userId: string;
  displayName: string;
  eventId: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  speedMps: number | null;
  headingDeg: number | null;
  source: 'gps' | 'simulated';
  kafkaPartition: number;
  kafkaOffset: bigint;
}

export interface LatestLocationRow {
  userId: string;
  displayName: string;
  lat: number;
  lng: number;
  recordedAt: Date;
  receivedAtMs: number;
}

export interface DownsampleOptions {
  minDistanceM: number;
  minIntervalMs: number;
}

export interface WritePlan {
  historyRows: HistoryRow[];
  latestRows: LatestLocationRow[];
  /** Per-user state updates to apply ONLY after the Postgres transaction commits. */
  keptUpdates: Map<string, KeptPoint>;
  skippedDownsampled: number;
  skippedOutOfOrder: number;
}

/**
 * Pure batch write planner (zero I/O).
 *
 * Rules (docs/plan/07-data-storage.md):
 * 1. Downsample per user: keep a point if moved >= minDistanceM OR >= minIntervalMs elapsed
 *    since the user's last kept point.
 * 2. Out-of-order / replay guard: an event older than (or identical to) the last kept point
 *    never regresses downsampling state or overwrites `latestRows`.
 * 3. Collapse `user_last_location` to at most ONE upsert per user per batch.
 * 4. `lastKept` is NOT mutated here — the caller merges `keptUpdates` only after DB COMMIT.
 */
export function planBatchWrites(
  items: readonly ValidatedBatchItem[],
  lastKept: ReadonlyMap<string, KeptPoint>,
  options: DownsampleOptions,
): WritePlan {
  const historyRows: HistoryRow[] = [];
  const latestByUser = new Map<string, LatestLocationRow>();
  const keptUpdates = new Map<string, KeptPoint>();
  let skippedDownsampled = 0;
  let skippedOutOfOrder = 0;

  for (const { event, partition, offset } of items) {
    const existingLatest = latestByUser.get(event.userId);
    if (!existingLatest || event.receivedAt >= existingLatest.receivedAtMs) {
      latestByUser.set(event.userId, {
        userId: event.userId,
        displayName: event.displayName,
        lat: event.position.lat,
        lng: event.position.lng,
        recordedAt: new Date(event.receivedAt),
        receivedAtMs: event.receivedAt,
      });
    }

    const prevKept = keptUpdates.get(event.userId) ?? lastKept.get(event.userId);
    if (prevKept) {
      if (event.receivedAt < prevKept.receivedAt) {
        skippedOutOfOrder += 1;
        continue;
      }
      if (event.receivedAt === prevKept.receivedAt && event.eventId === prevKept.eventId) {
        // Replayed point already recorded as the user's latest kept history point.
        skippedDownsampled += 1;
        continue;
      }
    }

    const shouldKeep =
      !prevKept ||
      event.receivedAt - prevKept.receivedAt >= options.minIntervalMs ||
      haversineMeters(prevKept, event.position) >= options.minDistanceM;

    if (shouldKeep) {
      historyRows.push({
        recordedAt: new Date(event.receivedAt),
        userId: event.userId,
        displayName: event.displayName,
        eventId: event.eventId,
        lat: event.position.lat,
        lng: event.position.lng,
        accuracyM: event.position.accuracyM,
        speedMps: event.position.speedMps,
        headingDeg: event.position.headingDeg,
        source: event.source,
        kafkaPartition: partition,
        kafkaOffset: BigInt(offset),
      });
      keptUpdates.set(event.userId, {
        lat: event.position.lat,
        lng: event.position.lng,
        receivedAt: event.receivedAt,
        eventId: event.eventId,
      });
    } else {
      skippedDownsampled += 1;
    }
  }

  return {
    historyRows,
    latestRows: [...latestByUser.values()],
    keptUpdates,
    skippedDownsampled,
    skippedOutOfOrder,
  };
}
