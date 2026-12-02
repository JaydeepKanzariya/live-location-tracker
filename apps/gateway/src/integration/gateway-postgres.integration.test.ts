import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GATEWAY_PG_POOL_DEFAULTS, PostgresGatewayDatabase } from '../db/postgres.js';
import { ORIGIN, TestEnv, sleep, type Pod } from './harness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE_DIR = path.resolve(__dirname, '..', '..', '..', 'history-writer', 'drizzle');

async function applyMigrationsSql(connectionString: string): Promise<void> {
  // Dedicated one-shot migration pool (like `migrate.ts`): `CREATE EXTENSION postgis` loads
  // `spatial_ref_sys` (~4 s on cold container), exceeding the gateway's 2 s runtime query_timeout.
  const migrationPool = new pg.Pool({ connectionString, max: 1 });
  try {
    for (const file of ['0000_init.sql', '0001_users_erased_at.sql']) {
      const sql = await readFile(path.join(DRIZZLE_DIR, file), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await migrationPool.query(trimmed);
      }
    }
  } finally {
    await migrationPool.end();
  }
}

describe('gateway Postgres integration (users upsert + history API + erasure marker)', () => {
  const env = new TestEnv();
  let pgContainer: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let pod: Pod;

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('timescale/timescaledb-ha:pg17')
      .withDatabase('tracker')
      .withUsername('tracker')
      .withPassword('tracker')
      .start();
    await applyMigrationsSql(pgContainer.getConnectionUri());
    pool = new pg.Pool({
      connectionString: pgContainer.getConnectionUri(),
      ...GATEWAY_PG_POOL_DEFAULTS,
    });

    await env.start();
    pod = await env.addPod('gateway-pg', {}, { db: new PostgresGatewayDatabase(pool) });
  });

  afterAll(async () => {
    await env.stop();
    await pool?.end();
    await pgContainer?.stop();
  });

  it('[F10] upserts users in background, enforces RFC 7946 GeoJSON (null for <2 pts), and sets erased_at on DELETE', async () => {
    const [aliceCookie, bobCookie] = await Promise.all([
      env.login(pod, 'alice'),
      env.login(pod, 'bob'),
    ]);
    // Background upsert completes asynchronously right after login redirect
    await sleep(150);

    const userRows = await pool.query<{ id: string; display_name: string }>(
      'SELECT id, display_name FROM users ORDER BY id',
    );
    expect(userRows.rows).toEqual([
      { id: 'alice-sub', display_name: 'Alice' },
      { id: 'bob-sub', display_name: 'Bob' },
    ]);

    const now = Date.now();
    await pool.query(
      `INSERT INTO location_history (
         recorded_at, user_id, event_id, geom, accuracy_m, speed_mps, heading_deg, source, kafka_partition, kafka_offset
       ) VALUES
         ($1, 'alice-sub', $2::uuid, ST_SetSRID(ST_MakePoint(72.5714, 23.0225), 4326)::geography, 8, null, null, 'gps', 0, 1),
         ($3, 'alice-sub', $4::uuid, ST_SetSRID(ST_MakePoint(72.5750, 23.0260), 4326)::geography, 8, null, null, 'gps', 0, 2),
         ($3, 'bob-sub',   $5::uuid, ST_SetSRID(ST_MakePoint(77.5946, 12.9716), 4326)::geography, 8, null, null, 'gps', 1, 1)`,
      [
        new Date(now - 120_000),
        crypto.randomUUID(),
        new Date(now - 60_000),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ],
    );

    const getRes = await fetch(`${pod.baseUrl}/api/locations/history?window=30m`, {
      headers: { cookie: aliceCookie },
    });
    expect(getRes.status).toBe(200);
    const geojson = (await getRes.json()) as {
      type: string;
      geometry: { type: string; coordinates: [number, number][] } | null;
      properties: { userId: string; count: number; timestamps: string[] };
    };
    expect(geojson.type).toBe('Feature');
    expect(geojson.geometry?.type).toBe('LineString');
    expect(geojson.properties.userId).toBe('alice-sub');
    expect(geojson.properties.count).toBe(2);
    expect(geojson.geometry?.coordinates[0]?.[0]).toBeCloseTo(72.5714, 4);
    expect(geojson.geometry?.coordinates[0]?.[1]).toBeCloseTo(23.0225, 4);

    // 1 point -> RFC 7946 requires geometry: null while preserving properties.count === 1
    const rangeRes = await fetch(
      `${pod.baseUrl}/api/locations/history?from=${now - 180_000}&to=${now}&limit=1`,
      { headers: { cookie: aliceCookie } },
    );
    expect(rangeRes.status).toBe(200);
    const rangeJson = (await rangeRes.json()) as {
      geometry: unknown;
      properties: { count: number };
    };
    expect(rangeJson.geometry).toBeNull();
    expect(rangeJson.properties.count).toBe(1);

    // Right-to-erasure deletes ONLY Alice's rows and sets `users.erased_at`
    const dbNowBefore = (
      await pool.query<{ now: Date }>('SELECT now() AS now')
    ).rows[0]!.now.getTime();
    const delRes = await fetch(`${pod.baseUrl}/api/locations/history`, {
      method: 'DELETE',
      headers: { cookie: aliceCookie, origin: ORIGIN },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deletedRows: 2 });

    // [A1] `erased_at` comes from the DB clock: it falls inside the window bracketed by two
    // `SELECT now()` reads taken around the DELETE (a pod `new Date()` could not be compared this way
    // if the pod clock were skewed), and the repository takes no caller timestamp at all.
    const erasedRow = await pool.query<{ erased_at: Date | null }>(
      'SELECT erased_at FROM users WHERE id = $1',
      ['alice-sub'],
    );
    const erasedAtMs = erasedRow.rows[0]!.erased_at!.getTime();
    const dbNowAfter = (
      await pool.query<{ now: Date }>('SELECT now() AS now')
    ).rows[0]!.now.getTime();
    expect(erasedAtMs).toBeGreaterThanOrEqual(dbNowBefore);
    expect(erasedAtMs).toBeLessThanOrEqual(dbNowAfter);
    expect(PostgresGatewayDatabase.prototype.deleteUserHistory.length).toBe(1);

    // 0 points -> geometry: null, count: 0
    const aliceAfter = await fetch(`${pod.baseUrl}/api/locations/history?window=30m`, {
      headers: { cookie: aliceCookie },
    });
    const afterJson = (await aliceAfter.json()) as {
      geometry: unknown;
      properties: { count: number };
    };
    expect(afterJson.geometry).toBeNull();
    expect(afterJson.properties.count).toBe(0);

    const bobAfter = await fetch(`${pod.baseUrl}/api/locations/history?window=30m`, {
      headers: { cookie: bobCookie },
    });
    expect(((await bobAfter.json()) as { properties: { count: number } }).properties.count).toBe(1);
  });
});
