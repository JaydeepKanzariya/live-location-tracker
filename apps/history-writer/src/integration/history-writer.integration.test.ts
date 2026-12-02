import { TOPIC_NAMES, type LocationUpdatedEvent } from '@llt/contracts';
import { InMemoryEventBus, type ConsumedMessage } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { PostgresHistoryRepository } from '../repository.js';
import { HistoryWriter, SimulatedCrashError } from '../writer.js';

const BASE_TS = 1_800_000_000_000;

function makeMessage(
  offset: number,
  overrides: Partial<{
    userId: string;
    displayName: string;
    lat: number;
    lng: number;
    receivedAt: number;
    eventId: string;
  }> = {},
): ConsumedMessage {
  const event: LocationUpdatedEvent = {
    schemaVersion: 1,
    type: 'location.updated',
    eventId: overrides.eventId ?? crypto.randomUUID(),
    occurredAt: (overrides.receivedAt ?? BASE_TS) - 40,
    receivedAt: overrides.receivedAt ?? BASE_TS,
    userId: overrides.userId ?? 'alice-sub',
    displayName: overrides.displayName ?? 'Alice Rider',
    position: {
      lat: overrides.lat ?? 23.0225,
      lng: overrides.lng ?? 72.5714,
      accuracyM: 8,
      headingDeg: 90,
      speedMps: 4.5,
    },
    source: 'gps',
  };
  return {
    topic: TOPIC_NAMES.LOCATION_UPDATES,
    partition: 0,
    offset: String(offset),
    key: event.userId,
    value: JSON.stringify(event),
    headers: {},
    timestamp: String(event.receivedAt),
  };
}

describe('history-writer integration (TimescaleDB + PostGIS)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('timescale/timescaledb-ha:pg17')
      .withDatabase('tracker')
      .withUsername('tracker')
      .withPassword('tracker')
      .start();
    await runMigrations(container.getConnectionUri());
    pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE location_history, user_last_location, users CASCADE');
  });

  it('REPLAY (plan test 3 / exit check 1): crash after DB commit before offset commit -> restart -> row count unchanged', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new PostgresHistoryRepository(pool);

    // Batch 1 commits normally: keeps m0 (t=0), downsamples m1 (t=3s).
    const batch1 = [
      makeMessage(0, { receivedAt: BASE_TS, lat: 23.0225 }),
      makeMessage(1, { receivedAt: BASE_TS + 3_000, lat: 23.02251 }), // ~1.1 m -> downsampled
    ];

    const writer1 = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    const committedOffsets: string[] = [];
    await writer1.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: batch1,
      commitOffset: async (o) => {
        committedOffsets.push(o);
      },
      pause: () => {},
      resume: () => {},
    });
    expect(committedOffsets).toEqual(['1']);

    // Batch 2 has m2 (t=6s, downsampled against m0), m3 (t=35s, kept), m4 (t=38s, downsampled against m3).
    // Simulate a hard crash AFTER Postgres COMMIT and BEFORE Kafka offset commit!
    const batch2 = [
      makeMessage(2, { receivedAt: BASE_TS + 6_000, lat: 23.02252 }),
      makeMessage(3, { receivedAt: BASE_TS + 35_000, lat: 23.0235 }),
      makeMessage(4, { receivedAt: BASE_TS + 38_000, lat: 23.02351 }),
    ];

    const crashingWriter = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
      onAfterDbCommitBeforeOffsetCommit: () => {
        throw new SimulatedCrashError();
      },
    });

    await expect(
      crashingWriter.handleBatch({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        partition: 0,
        messages: batch2,
        commitOffset: async (o) => {
          committedOffsets.push(o);
        },
        pause: () => {},
        resume: () => {},
      }),
    ).rejects.toThrow(SimulatedCrashError);

    // Offset for batch 2 was NOT committed, yet Postgres already committed m3 (2 total rows: m0 + m3).
    expect(committedOffsets).toEqual(['1']);
    const countAfterCrash = Number(
      (await pool.query<{ count: string }>('SELECT count(*) FROM location_history')).rows[0]!.count,
    );
    expect(countAfterCrash).toBe(2);

    // Brand-new process starts with empty memory and replays batch 2 from uncommitted offset 2!
    const restartedWriter = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await restartedWriter.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: batch2,
      commitOffset: async (o) => {
        committedOffsets.push(o);
      },
      pause: () => {},
      resume: () => {},
    });

    expect(committedOffsets).toEqual(['1', '4']);
    const countAfterReplay = Number(
      (await pool.query<{ count: string }>('SELECT count(*) FROM location_history')).rows[0]!.count,
    );
    expect(countAfterReplay).toBe(countAfterCrash);
  });

  it('OUT OF ORDER (plan test 4): older receivedAt after newer does not overwrite user_last_location', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new PostgresHistoryRepository(pool);
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(0, { receivedAt: BASE_TS + 20_000, lat: 23.05, lng: 72.6 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    // Separate later batch delivers an older event for the same user.
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(1, { receivedAt: BASE_TS + 5_000, lat: 19.07, lng: 72.87 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    const latest = (
      await pool.query<{ lat: number; lng: number; recorded_at: Date }>(
        `SELECT ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng, recorded_at
         FROM user_last_location WHERE user_id = 'alice-sub'`,
      )
    ).rows[0]!;
    expect(latest.lat).toBeCloseTo(23.05, 5);
    expect(latest.lng).toBeCloseTo(72.6, 5);
    expect(latest.recorded_at.getTime()).toBe(BASE_TS + 20_000);
  });

  it('chunks bulk inserts cleanly when a batch has > 1,000 history rows', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new PostgresHistoryRepository(pool);
    const writer = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 2_000,
      downsample: { minDistanceM: 0, minIntervalMs: 1 }, // keep every point to exercise >1,000 chunking
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    const messages = Array.from({ length: 1_250 }, (_, i) =>
      makeMessage(i, { receivedAt: BASE_TS + i * 1_000, lat: 23 + i * 0.0002 }),
    );
    await writer.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages,
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    const count = Number(
      (await pool.query<{ count: string }>('SELECT count(*) FROM location_history')).rows[0]!.count,
    );
    expect(count).toBe(1_250);
  });

  it('ERASURE MARKER (A3): lagged or replayed events older than users.erased_at are skipped and do not reappear', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const repo = new PostgresHistoryRepository(pool);
    const writer1 = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer1.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(0, { receivedAt: BASE_TS + 10_000, lat: 23.0225 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    // Simulate DELETE /api/locations/history setting users.erased_at = BASE_TS + 20_000
    await pool.query('DELETE FROM location_history WHERE user_id = $1', ['alice-sub']);
    await pool.query('DELETE FROM user_last_location WHERE user_id = $1', ['alice-sub']);
    await pool.query('UPDATE users SET erased_at = $2 WHERE id = $1', [
      'alice-sub',
      new Date(BASE_TS + 20_000),
    ]);

    // Fresh writer replays a lagged event from BEFORE erased_at (t = BASE_TS + 15_000 <= BASE_TS + 20_000)
    const writer2 = new HistoryWriter({
      bus,
      repo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    await writer2.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(1, { receivedAt: BASE_TS + 15_000, lat: 23.03 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });

    const histAfterReplay = await pool.query<{ count: string }>(
      'SELECT count(*) FROM location_history WHERE user_id = $1',
      ['alice-sub'],
    );
    const latestAfterReplay = await pool.query<{ count: string }>(
      'SELECT count(*) FROM user_last_location WHERE user_id = $1',
      ['alice-sub'],
    );
    expect(Number(histAfterReplay.rows[0]!.count)).toBe(0);
    expect(Number(latestAfterReplay.rows[0]!.count)).toBe(0);

    // A brand-new update AFTER erased_at (t = BASE_TS + 25_000 > BASE_TS + 20_000) is persisted normally
    await writer2.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(2, { receivedAt: BASE_TS + 25_000, lat: 23.04 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });
    const histAfterNew = await pool.query<{ count: string }>(
      'SELECT count(*) FROM location_history WHERE user_id = $1',
      ['alice-sub'],
    );
    expect(Number(histAfterNew.rows[0]!.count)).toBe(1);
  });

  it('ERASURE RACE: interleaved DELETE and writeBatch with pre-erase points leave 0 rows in both lock orderings', async () => {
    const runErase = async (userId: string): Promise<void> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO users (id, issuer, display_name, erased_at)
           VALUES ($1, 'unknown', $1, now())
           ON CONFLICT (id) DO UPDATE SET
             erased_at = GREATEST(COALESCE(users.erased_at, now()), now())`,
          [userId],
        );
        await client.query('DELETE FROM location_history WHERE user_id = $1', [userId]);
        await client.query('DELETE FROM user_last_location WHERE user_id = $1', [userId]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };

    const dbNowMs = (
      await pool.query<{ now: Date }>('SELECT now() AS now')
    ).rows[0]!.now.getTime();

    // --- Interleaving 1: writeBatch locks users FOR SHARE first; concurrent erase starts right before INSERT ---
    await pool.query(
      `INSERT INTO users (id, issuer, display_name) VALUES ('alice-sub', 'keycloak', 'Alice')`,
    );
    let erasePromise: Promise<void> | undefined;
    const racingRepo = new PostgresHistoryRepository(pool, {
      onAfterLockUsersBeforeInsert: async () => {
        erasePromise = runErase('alice-sub');
        // Give the erase transaction time to attempt its users row lock (without FOR SHARE it
        // would commit right here and writeBatch would re-insert the pre-erase row after!).
        await new Promise((r) => setTimeout(r, 80));
      },
    });
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const writer1 = new HistoryWriter({
      bus,
      repo: racingRepo,
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });

    await writer1.handleBatch({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages: [makeMessage(0, { userId: 'alice-sub', receivedAt: dbNowMs - 5_000 })],
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });
    expect(erasePromise).toBeDefined();
    await erasePromise;

    const aliceHist = Number(
      (
        await pool.query<{ count: string }>(
          'SELECT count(*) FROM location_history WHERE user_id = $1',
          ['alice-sub'],
        )
      ).rows[0]!.count,
    );
    const aliceLatest = Number(
      (
        await pool.query<{ count: string }>(
          'SELECT count(*) FROM user_last_location WHERE user_id = $1',
          ['alice-sub'],
        )
      ).rows[0]!.count,
    );
    expect(aliceHist).toBe(0);
    expect(aliceLatest).toBe(0);

    // --- Interleaving 2: erase holds FOR UPDATE on users first; writeBatch blocks on FOR SHARE until COMMIT ---
    await pool.query(
      `INSERT INTO users (id, issuer, display_name) VALUES ('bob-sub', 'keycloak', 'Bob')`,
    );
    const eraseClient = await pool.connect();
    let writer2Done = false;
    let writer2Promise: Promise<void>;
    try {
      await eraseClient.query('BEGIN');
      await eraseClient.query(
        `INSERT INTO users (id, issuer, display_name, erased_at)
         VALUES ('bob-sub', 'unknown', 'bob-sub', now())
         ON CONFLICT (id) DO UPDATE SET
           erased_at = GREATEST(COALESCE(users.erased_at, now()), now())`,
      );
      await eraseClient.query('DELETE FROM location_history WHERE user_id = $1', ['bob-sub']);
      await eraseClient.query('DELETE FROM user_last_location WHERE user_id = $1', ['bob-sub']);

      const writer2 = new HistoryWriter({
        bus,
        repo: new PostgresHistoryRepository(pool),
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        groupId: 'location-db-writer',
        batchMaxSize: 500,
        downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
        logger: createLogger({ service: 'test', level: 'silent' }),
      });
      writer2Promise = writer2
        .handleBatch({
          topic: TOPIC_NAMES.LOCATION_UPDATES,
          partition: 0,
          messages: [makeMessage(1, { userId: 'bob-sub', receivedAt: dbNowMs - 5_000 })],
          commitOffset: async () => {},
          pause: () => {},
          resume: () => {},
        })
        .then(() => {
          writer2Done = true;
        });

      // writer2 must remain blocked on FOR SHARE while eraseClient holds FOR UPDATE
      await new Promise((r) => setTimeout(r, 80));
      expect(writer2Done).toBe(false);

      await eraseClient.query('COMMIT');
    } finally {
      eraseClient.release();
    }
    await writer2Promise!;

    const bobHist = Number(
      (
        await pool.query<{ count: string }>(
          'SELECT count(*) FROM location_history WHERE user_id = $1',
          ['bob-sub'],
        )
      ).rows[0]!.count,
    );
    const bobLatest = Number(
      (
        await pool.query<{ count: string }>(
          'SELECT count(*) FROM user_last_location WHERE user_id = $1',
          ['bob-sub'],
        )
      ).rows[0]!.count,
    );
    expect(bobHist).toBe(0);
    expect(bobLatest).toBe(0);
  });

  it('[A2] after DELETE, a nearby point within 30 s of the pre-erase point is stored (stale downsampling state dropped)', async () => {
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const writer = new HistoryWriter({
      bus,
      repo: new PostgresHistoryRepository(pool),
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      groupId: 'location-db-writer',
      batchMaxSize: 500,
      downsample: { minDistanceM: 10, minIntervalMs: 30_000 },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const batchOf = (messages: ConsumedMessage[]) => ({
      topic: TOPIC_NAMES.LOCATION_UPDATES,
      partition: 0,
      messages,
      commitOffset: async () => {},
      pause: () => {},
      resume: () => {},
    });
    const dbNowMs = (await pool.query<{ now: Date }>('SELECT now() AS now')).rows[0]!.now.getTime();
    const countRows = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ count: string }>(
            'SELECT count(*) FROM location_history WHERE user_id = $1',
            ['erin-sub'],
          )
        ).rows[0]!.count,
      );

    // The user shares: the writer keeps this point and caches it as the last-kept state.
    await writer.handleBatch(
      batchOf([makeMessage(0, { userId: 'erin-sub', receivedAt: dbNowMs - 10_000 })]),
    );
    expect(await countRows()).toBe(1);

    // DELETE /api/locations/history: erase marker from the DB clock, rows removed.
    await pool.query(
      `INSERT INTO users (id, issuer, display_name, erased_at)
       VALUES ('erin-sub', 'unknown', 'erin-sub', now())
       ON CONFLICT (id) DO UPDATE SET erased_at = GREATEST(COALESCE(users.erased_at, now()), now())`,
    );
    await pool.query('DELETE FROM location_history WHERE user_id = $1', ['erin-sub']);
    await pool.query('DELETE FROM user_last_location WHERE user_id = $1', ['erin-sub']);
    expect(await countRows()).toBe(0);

    // Same position, 5 s after the pre-erase point and AFTER the erase: must be stored.
    await writer.handleBatch(
      batchOf([makeMessage(1, { userId: 'erin-sub', receivedAt: dbNowMs + 5_000 })]),
    );
    expect(await countRows()).toBe(1);
  });

  it('[F10][C4] migration installs a 30-day TimescaleDB retention policy on location_history', async () => {
    const { rows } = await pool.query<{ drop_after: string }>(
      `SELECT config->>'drop_after' AS drop_after
       FROM timescaledb_information.jobs
       WHERE proc_name = 'policy_retention'
         AND hypertable_name = 'location_history'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.drop_after).toBe('30 days');
  });
});
