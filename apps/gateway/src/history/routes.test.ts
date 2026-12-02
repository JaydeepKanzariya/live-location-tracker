import { TOPIC_NAMES } from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import fastifyCookie from '@fastify/cookie';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayDatabase, HistoryPoint } from '../db/postgres.js';
import { InMemoryPlausibilityStore } from '../location/plausibility.js';
import { InMemoryGatewayPresenceStore } from '../presence/presence-reader.js';
import type { PendingLogin, SessionRecord, SessionStore } from '../session/session-store.js';
import { registerHistoryRoutes } from './routes.js';

class FakeSessionStore implements SessionStore {
  readonly sessions = new Map<string, SessionRecord>();
  async create(data: Omit<SessionRecord, 'createdAt'>): Promise<string> {
    const id = crypto.randomUUID();
    this.sessions.set(id, { ...data, createdAt: Date.now() });
    return id;
  }
  async get(id: string): Promise<SessionRecord | null> {
    return this.sessions.get(id) ?? null;
  }
  async peek(id: string): Promise<SessionRecord | null> {
    return this.sessions.get(id) ?? null;
  }
  async destroy(id: string): Promise<void> {
    this.sessions.delete(id);
  }
  roomId(id: string): string {
    return id;
  }
  async savePending(_s: string, _d: PendingLogin): Promise<void> {}
  async takePending(_s: string): Promise<PendingLogin | null> {
    return null;
  }
  async ping(): Promise<boolean> {
    return true;
  }
}

describe('history routes (unit)', { timeout: 15_000 }, () => {
  const NOW = 1_800_000_000_000;
  const ORIGIN = 'http://localhost:5173';

  async function buildTestApp(dbOverrides: Partial<GatewayDatabase> = {}) {
    const app = Fastify();
    await app.register(fastifyCookie);
    const store = new FakeSessionStore();
    const bus = new InMemoryEventBus(1);
    await bus.connect();
    const plausibility = new InMemoryPlausibilityStore();

    const aliceSid = await store.create({
      user: { sub: 'alice-sub', displayName: 'Alice' },
      idToken: null,
      refreshTokenEnc: null,
    });

    const db: GatewayDatabase = {
      upsertUser: async () => {},
      getUserHistory: async ({ userId }): Promise<HistoryPoint[]> =>
        userId === 'alice-sub'
          ? [
              { lng: 72.5714, lat: 23.0225, recordedAt: new Date(NOW - 60_000) },
              { lng: 72.572, lat: 23.023, recordedAt: new Date(NOW - 30_000) },
            ]
          : [],
      deleteUserHistory: async () => ({ deletedRows: 2, erasedAt: new Date(NOW + 5) }),
      close: async () => {},
      ...dbOverrides,
    };
    const presence = new InMemoryGatewayPresenceStore();

    registerHistoryRoutes(app, {
      store,
      db,
      bus,
      plausibility,
      presence,
      lastLocationTopic: TOPIC_NAMES.USER_LAST_LOCATION,
      sessionCookieName: 'sid',
      allowedOrigins: new Set([ORIGIN]),
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => NOW,
    });

    return { app, aliceSid, bus, plausibility, presence };
  }

  it('rejects unauthenticated GET and DELETE with 401', async () => {
    const { app } = await buildTestApp();
    const getRes = await app.inject({ method: 'GET', url: '/api/locations/history' });
    expect(getRes.statusCode).toBe(401);

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/locations/history',
      headers: { origin: ORIGIN },
    });
    expect(delRes.statusCode).toBe(401);
  });

  it('returns geometry: null for 0 or 1 point (RFC 7946) and a valid LineString for >= 2 points (B1)', async () => {
    const { app: app0, aliceSid: sid0 } = await buildTestApp({
      getUserHistory: async () => [],
    });
    const res0 = await app0.inject({
      method: 'GET',
      url: '/api/locations/history?window=30m',
      cookies: { sid: sid0 },
    });
    expect(res0.statusCode).toBe(200);
    expect(res0.json()).toMatchObject({
      type: 'Feature',
      geometry: null,
      properties: { userId: 'alice-sub', count: 0, timestamps: [] },
    });

    const { app: app1, aliceSid: sid1 } = await buildTestApp({
      getUserHistory: async () => [
        { lng: 72.5714, lat: 23.0225, recordedAt: new Date(NOW - 10_000) },
      ],
    });
    const res1 = await app1.inject({
      method: 'GET',
      url: '/api/locations/history?window=30m',
      cookies: { sid: sid1 },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({
      type: 'Feature',
      geometry: null,
      properties: { userId: 'alice-sub', count: 1 },
    });

    const { app: app2, aliceSid: sid2 } = await buildTestApp();
    const res2 = await app2.inject({
      method: 'GET',
      url: '/api/locations/history?window=30m',
      cookies: { sid: sid2 },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.headers['cache-control']).toBe('no-store');
    const body2 = res2.json() as {
      type: string;
      geometry: { type: string; coordinates: [number, number][] } | null;
      properties: { userId: string; count: number; timestamps: string[] };
    };
    expect(body2.type).toBe('Feature');
    expect(body2.geometry).toEqual({
      type: 'LineString',
      coordinates: [
        [72.5714, 23.0225],
        [72.572, 23.023],
      ],
    });
    expect(body2.properties.userId).toBe('alice-sub');
    expect(body2.properties.count).toBe(2);
    expect(body2.properties.timestamps).toHaveLength(2);
  });

  it('rejects unknown query keys (such as a spoofed ?userId=bob) and invalid windows with 400', async () => {
    const { app, aliceSid } = await buildTestApp();
    const spoof = await app.inject({
      method: 'GET',
      url: '/api/locations/history?userId=bob-sub',
      cookies: { sid: aliceSid },
    });
    expect(spoof.statusCode).toBe(400);

    const hugeWindow = await app.inject({
      method: 'GET',
      url: '/api/locations/history?window=90d',
      cookies: { sid: aliceSid },
    });
    expect(hugeWindow.statusCode).toBe(400);
  });

  it('enforces Origin check on DELETE (CSRF) and publishes tombstone on erasure', async () => {
    const { app, aliceSid, bus, plausibility } = await buildTestApp();
    await plausibility.setLast('alice-sub', { lat: 23, lng: 72, receivedAt: NOW });

    const badOrigin = await app.inject({
      method: 'DELETE',
      url: '/api/locations/history',
      cookies: { sid: aliceSid },
      headers: { origin: 'https://evil.example' },
    });
    expect(badOrigin.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'DELETE',
      url: '/api/locations/history',
      cookies: { sid: aliceSid },
      headers: { origin: ORIGIN },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, deletedRows: 2 });
    expect(await plausibility.getLast('alice-sub')).toBeNull();

    const tombstones = bus.getPublishedRecords(TOPIC_NAMES.USER_LAST_LOCATION);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]?.key).toBe('alice-sub');
    expect(tombstones[0]?.value).toBeNull();
  });

  it('[A1] DELETE never passes a pod-clock timestamp, so erased_at always comes from the DB clock', async () => {
    const deleteUserHistory = vi.fn(async (..._args: unknown[]) => ({
      deletedRows: 2,
      erasedAt: new Date(NOW + 5),
    }));
    const { app, aliceSid } = await buildTestApp({
      deleteUserHistory: deleteUserHistory as unknown as GatewayDatabase['deleteUserHistory'],
    });
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/locations/history',
      cookies: { sid: aliceSid },
      headers: { origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(deleteUserHistory).toHaveBeenCalledTimes(1);
    expect(deleteUserHistory.mock.calls[0]).toEqual(['alice-sub']);
  });

  it('[A3] DELETE clears live presence and writes the offline tombstone at the DB erase time', async () => {
    const { app, aliceSid, presence } = await buildTestApp();
    const clearSpy = vi.spyOn(presence, 'clearPresence');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/locations/history',
      cookies: { sid: aliceSid },
      headers: { origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(clearSpy).toHaveBeenCalledWith('alice-sub', NOW + 5);
  });

  it('returns 503 cleanly when Postgres is down', async () => {
    const { app, aliceSid } = await buildTestApp({
      getUserHistory: async () => {
        throw new Error('database offline');
      },
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/locations/history',
      cookies: { sid: aliceSid },
    });
    expect(res.statusCode).toBe(503);
  });

  it('rejects ambiguous short numeric timestamps (epoch seconds) while accepting epoch ms and ISO-8601', async () => {
    const { app, aliceSid } = await buildTestApp();
    // 10-digit epoch seconds must be rejected rather than silently parsed as 1970.
    const epochSeconds = await app.inject({
      method: 'GET',
      url: '/api/locations/history?from=1700000000&to=1700003600',
      cookies: { sid: aliceSid },
    });
    expect(epochSeconds.statusCode).toBe(400);

    // 13-digit epoch ms succeeds.
    const epochMs = await app.inject({
      method: 'GET',
      url: `/api/locations/history?from=${NOW - 60_000}&to=${NOW}`,
      cookies: { sid: aliceSid },
    });
    expect(epochMs.statusCode).toBe(200);

    // ISO-8601 succeeds.
    const iso = await app.inject({
      method: 'GET',
      url: `/api/locations/history?from=${encodeURIComponent(new Date(NOW - 60_000).toISOString())}&to=${encodeURIComponent(new Date(NOW).toISOString())}`,
      cookies: { sid: aliceSid },
    });
    expect(iso.statusCode).toBe(200);
  });
});
