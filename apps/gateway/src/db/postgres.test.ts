import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PostgresGatewayDatabase } from './postgres.js';

describe('PostgresGatewayDatabase', () => {
  it('[#10] routes login upserts to authPool and history REST read/delete to historyPool', async () => {
    const authQuery = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const authEnd = vi.fn(async () => undefined);
    const authPool = {
      query: authQuery,
      connect: vi.fn(),
      end: authEnd,
    } as unknown as pg.Pool;

    const historyClientQuery = vi.fn(async (sql: string) => {
      if (sql.includes('RETURNING erased_at')) {
        return { rows: [{ erased_at: new Date('2026-12-16T00:00:00Z') }], rowCount: 1 };
      }
      if (sql.includes('DELETE FROM location_history')) {
        return { rows: [], rowCount: 3 };
      }
      return { rows: [], rowCount: 0 };
    });
    const historyClientRelease = vi.fn();
    const historyQuery = vi.fn(async () => ({
      rows: [{ lng: 72.5714, lat: 23.0225, recorded_at: new Date('2026-12-16T00:00:00Z') }],
    }));
    const historyConnect = vi.fn(async () => ({
      query: historyClientQuery,
      release: historyClientRelease,
    }));
    const historyEnd = vi.fn(async () => undefined);
    const historyPool = {
      query: historyQuery,
      connect: historyConnect,
      end: historyEnd,
    } as unknown as pg.Pool;

    const db = new PostgresGatewayDatabase(authPool, historyPool);

    await db.upsertUser({ id: 'alice', issuer: 'https://auth.test', displayName: 'Alice' });
    expect(authQuery).toHaveBeenCalledTimes(1);
    expect(historyQuery).not.toHaveBeenCalled();

    const points = await db.getUserHistory({
      userId: 'alice',
      from: new Date('2026-12-15T00:00:00Z'),
      to: new Date('2026-12-16T00:00:00Z'),
      limit: 100,
    });
    expect(points).toHaveLength(1);
    expect(historyQuery).toHaveBeenCalledTimes(1);
    expect(authQuery).toHaveBeenCalledTimes(1);

    const erased = await db.deleteUserHistory('alice');
    expect(erased.deletedRows).toBe(3);
    expect(historyConnect).toHaveBeenCalledTimes(1);
    expect(authPool.connect).not.toHaveBeenCalled();
    expect(historyClientRelease).toHaveBeenCalledTimes(1);

    await db.close();
    expect(authEnd).toHaveBeenCalledTimes(1);
    expect(historyEnd).toHaveBeenCalledTimes(1);
  });
});
