import type pg from 'pg';

/**
 * Tight connection + query/statement timeouts for the gateway Postgres pools so a hung
 * database connection can never tie up HTTP threads.
 *
 * Separate pools (#10): login user upserts (`authPool`) and owner history REST queries
 * (`historyPool`) never contend for the same pool slots.
 */
export const GATEWAY_PG_POOL_DEFAULTS = {
  max: 5,
  connectionTimeoutMillis: 3_000,
  query_timeout: 2_000,
  statement_timeout: 2_000,
} as const;

export const GATEWAY_AUTH_PG_POOL_DEFAULTS = {
  ...GATEWAY_PG_POOL_DEFAULTS,
  max: 5,
} as const;

export const GATEWAY_HISTORY_PG_POOL_DEFAULTS = {
  ...GATEWAY_PG_POOL_DEFAULTS,
  max: 10,
} as const;

export interface UpsertUserInput {
  id: string;
  issuer: string;
  displayName: string;
  email?: string;
}

export interface HistoryQueryInput {
  userId: string;
  from: Date;
  to: Date;
  limit: number;
}

export interface HistoryPoint {
  lng: number;
  lat: number;
  recordedAt: Date;
}

export interface EraseResult {
  deletedRows: number;
  /** The erase cutoff, stamped by the PostgreSQL clock (`now()`). */
  erasedAt: Date;
}

export interface GatewayDatabase {
  upsertUser(input: UpsertUserInput): Promise<void>;
  getUserHistory(input: HistoryQueryInput): Promise<HistoryPoint[]>;
  /** Deletes the user's history and stamps `users.erased_at` with the DB clock (no caller timestamp). */
  deleteUserHistory(userId: string): Promise<EraseResult>;
  close(): Promise<void>;
}

/**
 * Small Postgres repository owned by the gateway for:
 * 1. Mirroring OIDC users into `users` at login (`ON CONFLICT DO UPDATE`).
 * 2. Serving owner-only `GET /api/locations/history` and `DELETE /api/locations/history`.
 *
 * Live location tracking NEVER touches this database on the hot path, and `/readyz` intentionally
 * excludes Postgres so a database outage never interrupts live map tracking or login.
 */
export class PostgresGatewayDatabase implements GatewayDatabase {
  private readonly historyPool: pg.Pool;

  constructor(
    private readonly authPool: pg.Pool,
    historyPool?: pg.Pool,
  ) {
    this.historyPool = historyPool ?? authPool;
  }

  async upsertUser(input: UpsertUserInput): Promise<void> {
    await this.authPool.query(
      `INSERT INTO users (id, issuer, display_name, email, last_login_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (id) DO UPDATE SET
         issuer = EXCLUDED.issuer,
         display_name = EXCLUDED.display_name,
         email = COALESCE(EXCLUDED.email, users.email),
         last_login_at = now()`,
      [input.id, input.issuer, input.displayName, input.email ?? null],
    );
  }

  async getUserHistory(input: HistoryQueryInput): Promise<HistoryPoint[]> {
    // Select the newest `limit` points using the `(user_id, recorded_at DESC)` hypertable index,
    // then order ascending so GeoJSON LineString coordinates run start -> finish chronologically.
    const { rows } = await this.historyPool.query<{
      lng: number;
      lat: number;
      recorded_at: Date;
    }>(
      `SELECT lng, lat, recorded_at
       FROM (
         SELECT
           ST_X(geom::geometry) AS lng,
           ST_Y(geom::geometry) AS lat,
           recorded_at
         FROM location_history
         WHERE user_id = $1
           AND recorded_at >= $2
           AND recorded_at <= $3
         ORDER BY recorded_at DESC
         LIMIT $4
       ) recent
       ORDER BY recorded_at ASC`,
      [input.userId, input.from, input.to, input.limit],
    );

    return rows.map((r) => ({
      lng: Number(r.lng),
      lat: Number(r.lat),
      recordedAt: r.recorded_at,
    }));
  }

  async deleteUserHistory(userId: string): Promise<EraseResult> {
    const client = await this.historyPool.connect();
    try {
      await client.query('BEGIN');
      // `erased_at` is ALWAYS stamped by PostgreSQL `now()`, never by a gateway pod clock, so it is
      // one consistent cutoff for every pod. `ON CONFLICT DO UPDATE` takes a row lock on
      // `users(id)` that serializes with `history-writer`'s `SELECT ... FOR SHARE`.
      const marker = await client.query<{ erased_at: Date }>(
        `INSERT INTO users (id, issuer, display_name, erased_at)
         VALUES ($1, 'unknown', $1, now())
         ON CONFLICT (id) DO UPDATE SET
           erased_at = GREATEST(COALESCE(users.erased_at, now()), now())
         RETURNING erased_at`,
        [userId],
      );
      const hist = await client.query('DELETE FROM location_history WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM user_last_location WHERE user_id = $1', [userId]);
      await client.query('COMMIT');
      const erasedAt = marker.rows[0]?.erased_at;
      if (!erasedAt) throw new Error('erasure marker was not returned by Postgres');
      return { deletedRows: hist.rowCount ?? 0, erasedAt };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.authPool.end();
    if (this.historyPool !== this.authPool) {
      await this.historyPool.end();
    }
  }
}

/** Default stand-in used by unit/Redis-only tests that do not exercise Postgres. */
export class NoopGatewayDatabase implements GatewayDatabase {
  async upsertUser(): Promise<void> {}
  async getUserHistory(): Promise<HistoryPoint[]> {
    return [];
  }
  async deleteUserHistory(): Promise<EraseResult> {
    return { deletedRows: 0, erasedAt: new Date() };
  }
  async close(): Promise<void> {}
}
