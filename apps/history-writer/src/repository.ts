import type pg from 'pg';
import type { HistoryRow, KeptPoint, LatestLocationRow, WritePlan } from './planner.js';

/** Plan 07 rule: multi-row INSERT statements are capped at 1,000 rows per statement. */
export const MAX_ROWS_PER_STATEMENT = 1_000;

export interface WriteBatchResult {
  historyInserted: number;
  latestUpserted: number;
  skippedErased?: number;
  /**
   * `event_id`s of the `location_history` rows this call ACTUALLY inserted (excludes rows skipped
   * by the erasure marker or by `ON CONFLICT DO NOTHING`). The writer advances its per-user
   * downsampling state only from these.
   */
  insertedEventIds: ReadonlySet<string>;
}

export interface HistoryRepository {
  getLastKeptForUsers(userIds: readonly string[]): Promise<Map<string, KeptPoint>>;
  /** `users.erased_at` (epoch ms) for each given user that has an erasure marker. */
  getErasedAtForUsers(userIds: readonly string[]): Promise<Map<string, number>>;
  writeBatch(plan: WritePlan): Promise<WriteBatchResult>;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export interface PostgresHistoryRepositoryOptions {
  /**
   * @internal Test-only concurrency hook invoked inside `writeBatch`'s transaction right AFTER
   * `SELECT ... FOR SHARE` on `users` and BEFORE inserting rows. Used to deterministically
   * interleave a concurrent `DELETE /api/locations/history` transaction in integration tests.
   */
  onAfterLockUsersBeforeInsert?: () => Promise<void> | void;
}

export class PostgresHistoryRepository implements HistoryRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly options: PostgresHistoryRepositoryOptions = {},
  ) {}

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

  async getErasedAtForUsers(userIds: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (userIds.length === 0) return out;
    const { rows } = await this.pool.query<{ id: string; erased_at: Date }>(
      `SELECT id, erased_at FROM users WHERE id = ANY($1::text[]) AND erased_at IS NOT NULL`,
      [userIds],
    );
    for (const row of rows) out.set(row.id, row.erased_at.getTime());
    return out;
  }

  async writeBatch(plan: WritePlan): Promise<WriteBatchResult> {
    if (plan.historyRows.length === 0 && plan.latestRows.length === 0) {
      return {
        historyInserted: 0,
        latestUpserted: 0,
        skippedErased: 0,
        insertedEventIds: new Set<string>(),
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Ensure a minimal `users` row exists before touching `user_last_location` (which has a
      // foreign key REFERENCES users(id)). WHY: if a user signed in while Postgres was down
      // (Exit Check 2) or is a synthetic rider from `apps/simulator`, no `users` row exists yet.
      // `ON CONFLICT (id) DO NOTHING` never overwrites real OIDC claims or `erased_at`.
      await this.insertFallbackUsers(client, plan.historyRows, plan.latestRows);

      // Right-to-erasure guard: take `FOR SHARE` row locks on every affected `users` row in
      // deterministic `ORDER BY id` order so this batch serializes with any concurrent
      // `DELETE /api/locations/history` (`ON CONFLICT DO UPDATE` FOR UPDATE lock).
      const erasedByUser = await this.lockAndLoadErasedCutoffs(
        client,
        plan.historyRows,
        plan.latestRows,
      );

      // Test-only concurrency hook (unused in production).
      if (this.options.onAfterLockUsersBeforeInsert) {
        await this.options.onAfterLockUsersBeforeInsert();
      }

      const historyRows = plan.historyRows.filter((row) => {
        const erasedAtMs = erasedByUser.get(row.userId);
        return erasedAtMs === undefined || row.recordedAt.getTime() > erasedAtMs;
      });
      const latestRows = plan.latestRows.filter((row) => {
        const erasedAtMs = erasedByUser.get(row.userId);
        return erasedAtMs === undefined || row.recordedAt.getTime() > erasedAtMs;
      });
      const skippedErased = plan.historyRows.length - historyRows.length;

      const insertedEventIds = new Set<string>();
      for (const chunk of chunkArray(historyRows, MAX_ROWS_PER_STATEMENT)) {
        for (const id of await this.insertHistoryChunk(client, chunk)) insertedEventIds.add(id);
      }
      const historyInserted = insertedEventIds.size;

      let latestUpserted = 0;
      for (const chunk of chunkArray(latestRows, MAX_ROWS_PER_STATEMENT)) {
        latestUpserted += await this.upsertLatestChunk(client, chunk);
      }

      await client.query('COMMIT');
      return { historyInserted, latestUpserted, skippedErased, insertedEventIds };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async lockAndLoadErasedCutoffs(
    client: pg.PoolClient,
    historyRows: readonly HistoryRow[],
    latestRows: readonly LatestLocationRow[],
  ): Promise<Map<string, number>> {
    const userIds = new Set<string>();
    for (const r of historyRows) userIds.add(r.userId);
    for (const r of latestRows) userIds.add(r.userId);
    if (userIds.size === 0) return new Map();

    // Lock ALL affected user rows (even when `erased_at IS NULL`) so a concurrent erase waits
    // until our transaction commits (and then deletes any rows we inserted), or our `FOR SHARE`
    // waits until the erase commits and reads the new `erased_at`.
    const { rows } = await client.query<{ id: string; erased_at: Date | null }>(
      `SELECT id, erased_at
       FROM users
       WHERE id = ANY($1::text[])
       ORDER BY id
       FOR SHARE`,
      [[...userIds].sort()],
    );

    const out = new Map<string, number>();
    for (const row of rows) {
      if (row.erased_at !== null) {
        out.set(row.id, row.erased_at.getTime());
      }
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

    const entries = [...byUser.entries()].sort(([a], [b]) => a.localeCompare(b));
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
  ): Promise<string[]> {
    if (rows.length === 0) return [];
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
      return `($${b + 1}::timestamptz, $${b + 2}::text, $${b + 3}::uuid, ST_SetSRID(ST_MakePoint($${b + 4}::double precision, $${b + 5}::double precision), 4326)::geography, $${b + 6}::real, $${b + 7}::real, $${b + 8}::real, $${b + 9}::text, $${b + 10}::smallint, $${b + 11}::bigint)`;
    });

    const res = await client.query<{ event_id: string }>(
      `INSERT INTO location_history (
         recorded_at, user_id, event_id, geom,
         accuracy_m, speed_mps, heading_deg, source,
         kafka_partition, kafka_offset
       )
       SELECT
         v.recorded_at, v.user_id, v.event_id, v.geom,
         v.accuracy_m, v.speed_mps, v.heading_deg, v.source,
         v.kafka_partition, v.kafka_offset
       FROM (VALUES ${valuesSql.join(', ')}) AS v(
         recorded_at, user_id, event_id, geom,
         accuracy_m, speed_mps, heading_deg, source,
         kafka_partition, kafka_offset
       )
       JOIN users u ON u.id = v.user_id
       WHERE u.erased_at IS NULL OR v.recorded_at > u.erased_at
       ON CONFLICT (user_id, recorded_at, event_id) DO NOTHING
       RETURNING event_id::text AS event_id`,
      params,
    );
    return res.rows.map((r) => r.event_id);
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
      return `($${b + 1}::text, ST_SetSRID(ST_MakePoint($${b + 2}::double precision, $${b + 3}::double precision), 4326)::geography, $${b + 4}::timestamptz)`;
    });

    const res = await client.query(
      `INSERT INTO user_last_location (user_id, geom, recorded_at, updated_at)
       SELECT v.user_id, v.geom, v.recorded_at, now()
       FROM (VALUES ${valuesSql.join(', ')}) AS v(user_id, geom, recorded_at)
       JOIN users u ON u.id = v.user_id
       WHERE u.erased_at IS NULL OR v.recorded_at > u.erased_at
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
