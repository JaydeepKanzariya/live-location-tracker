import type pg from 'pg';
import type { HistoryRow, KeptPoint, LatestLocationRow, WritePlan } from './planner.js';

/** Plan 07 rule: multi-row INSERT statements are capped at 1,000 rows per statement. */
export const MAX_ROWS_PER_STATEMENT = 1_000;

export interface WriteBatchResult {
  historyInserted: number;
  latestUpserted: number;
  skippedErased?: number;
}

export interface HistoryRepository {
  getLastKeptForUsers(userIds: readonly string[]): Promise<Map<string, KeptPoint>>;
  writeBatch(plan: WritePlan): Promise<WriteBatchResult>;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export class PostgresHistoryRepository implements HistoryRepository {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Seeds the per-user downsampling state on process startup, partition rebalance, or LRU eviction.
   */
  async getLastKeptForUsers(userIds: readonly string[]): Promise<Map<string, KeptPoint>> {
    const result = new Map<string, KeptPoint>();
    if (userIds.length === 0) return result;

    const { rows } = await this.pool.query<{
      user_id: string;
      event_id: string;
      lat: number;
      lng: number;
      recorded_at: Date;
    }>(
      `SELECT DISTINCT ON (user_id)
         user_id,
         event_id,
         ST_Y(geom::geometry) AS lat,
         ST_X(geom::geometry) AS lng,
         recorded_at
       FROM location_history
       WHERE user_id = ANY($1::text[])
       ORDER BY user_id, recorded_at DESC`,
      [userIds],
    );

    for (const row of rows) {
      result.set(row.user_id, {
        lat: Number(row.lat),
        lng: Number(row.lng),
        receivedAt: row.recorded_at.getTime(),
        eventId: row.event_id,
      });
    }
    return result;
  }

  async writeBatch(plan: WritePlan): Promise<WriteBatchResult> {
    if (plan.historyRows.length === 0 && plan.latestRows.length === 0) {
      return { historyInserted: 0, latestUpserted: 0, skippedErased: 0 };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Ensure a minimal `users` row exists before touching `user_last_location` (which has a
      // foreign key REFERENCES users(id)). WHY: if a user signed in while Postgres was down
      // (Exit Check 2) or is a synthetic rider from `apps/simulator`, no `users` row exists yet.
      // `ON CONFLICT (id) DO NOTHING` never overwrites real OIDC claims or `erased_at`.
      await this.insertFallbackUsers(client, plan.historyRows, plan.latestRows);

      // Right-to-erasure guard: skip any lagged or replayed Kafka event whose `recorded_at` is
      // at or before the user's `users.erased_at` marker set by `DELETE /api/locations/history`.
      const erasedByUser = await this.loadErasedCutoffs(client, plan.historyRows, plan.latestRows);
      const historyRows = plan.historyRows.filter((row) => {
        const erasedAtMs = erasedByUser.get(row.userId);
        return erasedAtMs === undefined || row.recordedAt.getTime() > erasedAtMs;
      });
      const latestRows = plan.latestRows.filter((row) => {
        const erasedAtMs = erasedByUser.get(row.userId);
        return erasedAtMs === undefined || row.recordedAt.getTime() > erasedAtMs;
      });
      const skippedErased = plan.historyRows.length - historyRows.length;

      let historyInserted = 0;
      for (const chunk of chunkArray(historyRows, MAX_ROWS_PER_STATEMENT)) {
        historyInserted += await this.insertHistoryChunk(client, chunk);
      }

      let latestUpserted = 0;
      for (const chunk of chunkArray(latestRows, MAX_ROWS_PER_STATEMENT)) {
        latestUpserted += await this.upsertLatestChunk(client, chunk);
      }

      await client.query('COMMIT');
      return { historyInserted, latestUpserted, skippedErased };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async loadErasedCutoffs(
    client: pg.PoolClient,
    historyRows: readonly HistoryRow[],
    latestRows: readonly LatestLocationRow[],
  ): Promise<Map<string, number>> {
    const userIds = new Set<string>();
    for (const r of historyRows) userIds.add(r.userId);
    for (const r of latestRows) userIds.add(r.userId);
    if (userIds.size === 0) return new Map();

    const { rows } = await client.query<{ id: string; erased_at: Date }>(
      `SELECT id, erased_at
       FROM users
       WHERE id = ANY($1::text[])
         AND erased_at IS NOT NULL`,
      [[...userIds]],
    );

    const out = new Map<string, number>();
    for (const row of rows) {
      out.set(row.id, row.erased_at.getTime());
    }
    return out;
  }

  private async insertFallbackUsers(
    client: pg.PoolClient,
    historyRows: readonly HistoryRow[],
    latestRows: readonly LatestLocationRow[],
  ): Promise<void> {
    const byUser = new Map<string, string>();
    for (const row of historyRows) byUser.set(row.userId, row.displayName);
    for (const row of latestRows) byUser.set(row.userId, row.displayName);
    if (byUser.size === 0) return;

    const entries = [...byUser.entries()];
    for (const chunk of chunkArray(entries, MAX_ROWS_PER_STATEMENT)) {
      const params: unknown[] = [];
      const placeholders = chunk.map(([userId, displayName], idx) => {
        const base = idx * 3;
        params.push(userId, 'unknown', displayName);
        return `($${base + 1}, $${base + 2}, $${base + 3})`;
      });
      await client.query(
        `INSERT INTO users (id, issuer, display_name)
         VALUES ${placeholders.join(', ')}
         ON CONFLICT (id) DO NOTHING`,
        params,
      );
    }
  }

  private async insertHistoryChunk(
    client: pg.PoolClient,
    rows: readonly HistoryRow[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const params: unknown[] = [];
    const valuesSql = rows.map((row, idx) => {
      const b = idx * 11;
      params.push(
        row.recordedAt,
        row.userId,
        row.eventId,
        row.lng, // PostGIS ST_MakePoint takes (longitude, latitude)
        row.lat,
        row.accuracyM,
        row.speedMps,
        row.headingDeg,
        row.source,
        row.kafkaPartition,
        row.kafkaOffset.toString(),
      );
      return `($${b + 1}, $${b + 2}, $${b + 3}::uuid, ST_SetSRID(ST_MakePoint($${b + 4}, $${b + 5}), 4326)::geography, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}::bigint)`;
    });

    const res = await client.query(
      `INSERT INTO location_history (
         recorded_at, user_id, event_id, geom,
         accuracy_m, speed_mps, heading_deg, source,
         kafka_partition, kafka_offset
       )
       VALUES ${valuesSql.join(', ')}
       ON CONFLICT (user_id, recorded_at, event_id) DO NOTHING`,
      params,
    );
    return res.rowCount ?? 0;
  }

  private async upsertLatestChunk(
    client: pg.PoolClient,
    rows: readonly LatestLocationRow[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const params: unknown[] = [];
    const valuesSql = rows.map((row, idx) => {
      const b = idx * 4;
      params.push(row.userId, row.lng, row.lat, row.recordedAt);
      return `($${b + 1}, ST_SetSRID(ST_MakePoint($${b + 2}, $${b + 3}), 4326)::geography, $${b + 4}, now())`;
    });

    const res = await client.query(
      `INSERT INTO user_last_location (user_id, geom, recorded_at, updated_at)
       VALUES ${valuesSql.join(', ')}
       ON CONFLICT (user_id) DO UPDATE SET
         geom = EXCLUDED.geom,
         recorded_at = EXCLUDED.recorded_at,
         updated_at = now()
       WHERE EXCLUDED.recorded_at >= user_last_location.recorded_at`,
      params,
    );
    return res.rowCount ?? 0;
  }
}
