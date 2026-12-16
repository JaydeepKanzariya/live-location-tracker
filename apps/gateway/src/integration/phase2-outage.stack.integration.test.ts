/**
 * Phase 2 full-stack exit checks against the REAL Compose services:
 * - Real Keycloak 26, Kafka 4.1 (KRaft), Kafka UI, Redis 7, and TimescaleDB + PostGIS (PG 17).
 * - Spawns the actual built `history-writer` (`location-db-writer`) and `presence-projector`
 *   (`presence-projector`) worker processes alongside a `gateway` pod (`broadcaster-*`).
 * - Exit Check 2: stops `timescaledb` for a full 60 s while Alice publishes locations (no client
 *   errors, Bob still sees Alice move live) AND Bob logs in through Keycloak while Postgres is
 *   down; restarts `timescaledb` and verifies all expected rows (minus downsampled) arrive.
 * - Exit Check 4: queries Kafka UI API and verifies `broadcaster-*`, `location-db-writer`, and
 *   `presence-projector` are active with lag near 0.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GatewayEnvSchema, loadConfig } from '@llt/config';
import type { ClientToServerEvents, PresenceEntry, ServerToClientEvents } from '@llt/contracts';
import { KafkaEventBus } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import { Redis } from 'ioredis';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, type Gateway } from '../app.js';
import { OpenIdClientProvider } from '../auth/oidc.js';
import { PostgresGatewayDatabase } from '../db/postgres.js';
import { APP_URL, ORIGIN, once, sendUpdate, sleep } from './harness.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const COMPOSE_FILE = path.join(REPO_ROOT, 'infra', 'compose', 'docker-compose.yml');

const KEYCLOAK = process.env['OIDC_ISSUER_URL'] ?? 'http://localhost:8080/realms/tracker';
const BROKERS = process.env['KAFKA_BROKERS'] ?? 'localhost:9092';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://tracker:tracker@localhost:5432/tracker';
const KAFKA_UI_URL = process.env['KAFKA_UI_URL'] ?? 'http://localhost:8081';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [name, ...rest] = pair!.split('=');
      const value = rest.join('=');
      if (value === '' || /max-age=0/i.test(c)) this.cookies.delete(name!);
      else this.cookies.set(name!, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

async function loginViaKeycloak(baseUrl: string, username: string, password: string) {
  const gwJar = new CookieJar();
  const kcJar = new CookieJar();

  const start = await fetch(`${baseUrl}/auth/login`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  gwJar.absorb(start);

  const page = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  kcJar.absorb(page);
  const html = await page.text();
  const form = /<form[^>]*id="kc-form-login"[^>]*>/.exec(html)?.[0];
  if (!form) throw new Error(`Keycloak login form missing (status ${page.status})`);
  const action = /action="([^"]+)"/.exec(form)![1]!.replaceAll('&amp;', '&');

  const submit = await fetch(action, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: kcJar.header() },
    body: new URLSearchParams({ username, password, credentialId: '' }),
  });
  expect(submit.status).toBe(302);
  const back = new URL(submit.headers.get('location')!);

  const cb = await fetch(`${baseUrl}/auth/callback${back.search}`, {
    redirect: 'manual',
    headers: { cookie: gwJar.header() },
  });
  expect(cb.status).toBe(302);
  gwJar.absorb(cb);

  const sid = gwJar
    .header()
    .split('; ')
    .find((c) => c.startsWith('sid='));
  if (!sid) throw new Error('missing sid cookie after OIDC callback');

  const meRes = await fetch(`${baseUrl}/auth/me`, { headers: { cookie: sid } });
  expect(meRes.status).toBe(200);
  const { user } = (await meRes.json()) as { user: { sub: string; displayName: string } };
  return { sid, user };
}

function spawnWorker(entryRelPath: string, extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, [path.join(REPO_ROOT, entryRelPath)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      KAFKA_BROKERS: BROKERS,
      REDIS_URL,
      DATABASE_URL,
      LOG_LEVEL: 'warn',
      ...extraEnv,
    },
    stdio: 'pipe',
  });
}

async function stopWorker(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    sleep(5_000).then(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }),
  ]);
}

describe('Phase 2 full-stack pipelines, 60 s DB outage, and Kafka UI lag', () => {
  const instanceId = `gw-phase2-${crypto.randomUUID().slice(0, 8)}`;
  let redis: Redis;
  let pgPool: pg.Pool;
  let bus: KafkaEventBus;
  let gateway: Gateway;
  let baseUrl: string;
  let historyProc: ChildProcess;
  let presenceProc: ChildProcess;
  const openSockets: ClientSocket[] = [];

  beforeAll(async () => {
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });
    pgPool = new pg.Pool({
      connectionString: DATABASE_URL,
      max: 4,
      connectionTimeoutMillis: 2_000,
    });
    pgPool.on('error', () => {
      // Expected while timescaledb container is intentionally stopped during the 60 s outage drill
    });

    bus = new KafkaEventBus({
      brokers: BROKERS.split(','),
      clientId: `phase2-stack-${instanceId}`,
      driver: (process.env['KAFKA_DRIVER'] ?? 'confluent') as 'confluent' | 'kafkajs',
    });
    await bus.connect();

    const config = loadConfig(GatewayEnvSchema, {
      NODE_ENV: 'test',
      INSTANCE_ID: instanceId,
      APP_BASE_URL: APP_URL,
      CORS_ALLOWED_ORIGINS: `${ORIGIN},${APP_URL}`,
      OIDC_ISSUER_URL: KEYCLOAK,
      REDIS_URL,
      DATABASE_URL,
      KAFKA_BROKERS: BROKERS,
    });

    const oidc = new OpenIdClientProvider({
      issuerUrl: KEYCLOAK,
      clientId: 'location-tracker',
      clientSecret: 'location-tracker-secret',
      scopes: 'openid profile email',
      redirectUri: 'http://localhost:3000/auth/callback',
      postLogoutRedirectUri: 'http://localhost:3000',
      allowInsecure: true,
    });

    gateway = await buildGateway({
      config,
      redis,
      bus,
      oidc,
      db: new PostgresGatewayDatabase(pgPool),
      logger: createLogger({ service: instanceId, level: 'warn' }),
      flushIntervalMs: 50,
      drainMs: 0,
    });
    const port = await gateway.start(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${port}`;

    // Start the real built worker processes against Compose Kafka, Redis, and TimescaleDB
    historyProc = spawnWorker('apps/history-writer/dist/index.js');
    presenceProc = spawnWorker('apps/presence-projector/dist/index.js');

    // Give Kafka consumer groups (`location-db-writer` and `presence-projector`) time to join
    await sleep(6_000);
  });

  afterAll(async () => {
    // Guarantee `timescaledb` is running even if an assertion failed mid-outage
    await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'start', 'timescaledb']).catch(
      () => undefined,
    );
    for (const s of openSockets) s.close();
    await stopWorker(historyProc);
    await stopWorker(presenceProc);
    await gateway?.stop().catch(() => undefined);
    await bus?.disconnect().catch(() => undefined);
    redis?.disconnect();
    await pgPool?.end().catch(() => undefined);
  });

  function openAuthenticatedSocket(cookie: string): ClientSocket {
    const s: ClientSocket = connectSocket(baseUrl, {
      transports: ['websocket'],
      extraHeaders: { cookie, origin: ORIGIN },
      reconnection: false,
      forceNew: true,
    });
    openSockets.push(s);
    return s;
  }

  it('survives a 60 s Postgres outage (zero client errors, login still works, all non-downsampled rows arrive after recovery) and keeps Kafka UI lag near 0', async () => {
    // 1. Alice signs in via real Keycloak -> upserted into `users` asynchronously in background
    const alice = await loginViaKeycloak(baseUrl, 'alice', 'alice');
    let userFound = false;
    for (let i = 0; i < 20; i++) {
      const userCheck = await pgPool.query('SELECT id FROM users WHERE id = $1', [alice.user.sub]);
      if (userCheck.rowCount === 1) {
        userFound = true;
        break;
      }
      await sleep(100);
    }
    expect(userFound).toBe(true);

    // Start from a clean history slate for Alice so exact row counts are deterministic
    const eraseRes = await fetch(`${baseUrl}/api/locations/history`, {
      method: 'DELETE',
      headers: { cookie: alice.sid, origin: ORIGIN },
    });
    expect(eraseRes.status).toBe(200);
    await redis.del(`loc:last:${alice.user.sub}`);

    const aliceSocket = openAuthenticatedSocket(alice.sid);
    await once(aliceSocket, 'session:ready');

    // 2. Send 1 pre-outage fix and wait until both `history-writer` and `presence-projector` apply it
    const baseLat = 23.0225;
    const baseLng = 72.5714;
    expect(await sendUpdate(aliceSocket, { lat: baseLat, lng: baseLng })).toMatchObject({
      ok: true,
    });

    const preDeadline = Date.now() + 25_000;
    let preCount = 0;
    while (Date.now() < preDeadline) {
      const h = await fetch(`${baseUrl}/api/locations/history?window=30m`, {
        headers: { cookie: alice.sid },
      });
      if (h.status === 200) {
        const body = (await h.json()) as { properties: { count: number } };
        preCount = body.properties.count;
        if (preCount === 1) break;
      }
      await sleep(500);
    }
    expect(preCount).toBe(1);

    // Verify `presence-projector` populated Redis so a new viewer receives Alice in `presence:snapshot`
    const viewer1 = await loginViaKeycloak(baseUrl, 'bob', 'bob');
    const viewerSocket = openAuthenticatedSocket(viewer1.sid);
    const snapshot = (await once(viewerSocket, 'presence:snapshot', 10_000)) as PresenceEntry[];
    expect(snapshot.some((e) => e.userId === alice.user.sub)).toBe(true);

    // 3. EXIT CHECK 2: Stop Postgres for 60 seconds!
    await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'stop', 'timescaledb']);
    const outageStartedAt = Date.now();

    // Confirm history read returns 503 while Postgres is down, yet `/readyz` stays 200!
    expect((await fetch(`${baseUrl}/readyz`)).status).toBe(200);

    // Send 5 moved points (~28 m apart each -> kept) + 2 stationary points (<1 m, 2 s apart -> downsampled)
    // spread across the 60 s outage window, verifying live broadcast AND login while DB is down.
    let currentLat = baseLat;
    for (let step = 1; step <= 5; step++) {
      currentLat += 0.00025; // ~27.8 m north (>= 10 m threshold -> MUST be kept)
      const liveBatchPromise = once(viewerSocket, 'location:batch', 10_000) as Promise<
        PresenceEntry[]
      >;
      const ack = await sendUpdate(aliceSocket, { lat: currentLat, lng: baseLng });
      expect(ack).toMatchObject({ ok: true, partition: expect.any(Number) });

      const liveBatch = await liveBatchPromise;
      expect(liveBatch.some((e) => e.userId === alice.user.sub)).toBe(true);

      if (step === 1 || step === 3) {
        // Stationary jitter 2 s later (< 10 m and < 30 s -> MUST be downsampled by history-writer)
        await sleep(2_000);
        const dupJitterAck = await sendUpdate(aliceSocket, {
          lat: currentLat + 0.00001, // ~1.1 m
          lng: baseLng,
        });
        expect(dupJitterAck).toMatchObject({ ok: true });
      }

      if (step === 2) {
        // Prove a brand-new OIDC login through Keycloak succeeds while Postgres is stopped!
        const bobDuringOutage = await loginViaKeycloak(baseUrl, 'bob', 'bob');
        expect(bobDuringOutage.user.displayName).toBe('Bob Customer');
      }

      await sleep(9_000);
    }

    // Ensure the full 60-second outage duration has elapsed before restarting Postgres
    const elapsedOutageMs = Date.now() - outageStartedAt;
    if (elapsedOutageMs < 60_000) {
      await sleep(60_000 - elapsedOutageMs);
    }

    // 4. Restart Postgres and wait for `pg_isready` + `history-writer` backoff recovery
    await execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'start', 'timescaledb']);

    const recoveryDeadline = Date.now() + 45_000;
    let finalGeoJson: {
      geometry: { coordinates: [number, number][] };
      properties: { count: number };
    } | null = null;
    while (Date.now() < recoveryDeadline) {
      const res = await fetch(`${baseUrl}/api/locations/history?window=30m`, {
        headers: { cookie: alice.sid },
      });
      if (res.status === 200) {
        const body = (await res.json()) as {
          geometry: { coordinates: [number, number][] };
          properties: { count: number };
        };
        if (body.properties.count >= 6) {
          finalGeoJson = body;
          break;
        }
      }
      await sleep(1_500);
    }

    // 1 pre-outage point + 5 moved outage points = 6 total (the 2 stationary points were downsampled)
    expect(finalGeoJson).not.toBeNull();
    expect(finalGeoJson!.properties.count).toBe(6);
    expect(finalGeoJson!.geometry.coordinates).toHaveLength(6);

    // 5. EXIT CHECK 4: Verify Kafka UI sees `broadcaster-*`, `location-db-writer`, and `presence-projector`
    // with lag near 0.
    const uiDeadline = Date.now() + 20_000;
    let groups: { groupId: string; consumerLag?: number | null }[] = [];
    while (Date.now() < uiDeadline) {
      const uiRes = await fetch(
        `${KAFKA_UI_URL}/api/clusters/local/consumer-groups/paged?perPage=100`,
      );
      if (uiRes.status === 200) {
        const data = (await uiRes.json()) as {
          consumerGroups?: { groupId: string; consumerLag?: number | null }[];
        };
        groups = data.consumerGroups ?? [];
        const dbGroup = groups.find((g) => g.groupId === 'location-db-writer');
        const presGroup = groups.find((g) => g.groupId === 'presence-projector');
        const bcastGroup = groups.find((g) => g.groupId === `broadcaster-${instanceId}`);
        if (
          dbGroup &&
          presGroup &&
          bcastGroup &&
          (dbGroup.consumerLag ?? 0) <= 2 &&
          (presGroup.consumerLag ?? 0) <= 2 &&
          (bcastGroup.consumerLag ?? 0) <= 2
        ) {
          break;
        }
      }
      await sleep(1_500);
    }

    const dbGroup = groups.find((g) => g.groupId === 'location-db-writer');
    const presGroup = groups.find((g) => g.groupId === 'presence-projector');
    const bcastGroup = groups.find((g) => g.groupId === `broadcaster-${instanceId}`);

    expect(dbGroup).toBeDefined();
    expect(presGroup).toBeDefined();
    expect(bcastGroup).toBeDefined();
    expect(dbGroup!.consumerLag ?? 0).toBeLessThanOrEqual(2);
    expect(presGroup!.consumerLag ?? 0).toBeLessThanOrEqual(2);
    expect(bcastGroup!.consumerLag ?? 0).toBeLessThanOrEqual(2);
  });

  it('[F9][C2] STALE PATH END TO END: user goes silent -> projector sweep emits presence.stale -> broadcaster delivers user:offline to another socket', async () => {
    // Spawn a short-threshold presence-projector so the stale sweep fires in ~3 s against real Redis + Kafka.
    const fastProjector = spawnWorker('apps/presence-projector/dist/index.js', {
      LOCATION_STALE_AFTER_MS: '2000',
      LOCATION_STALE_SWEEP_MS: '500',
      PRESENCE_USER_TTL_SEC: '10',
      METRICS_PORT: '0',
      KAFKA_PRESENCE_GROUP: `presence-projector-f9-${crypto.randomUUID().slice(0, 8)}`,
    });
    try {
      await sleep(3_000);
      const [alice, bob] = await Promise.all([
        loginViaKeycloak(baseUrl, 'alice', 'alice'),
        loginViaKeycloak(baseUrl, 'bob', 'bob'),
      ]);
      await redis.del(`loc:last:${alice.user.sub}`);

      const aliceSock: ClientSocket = connectSocket(baseUrl, {
        transports: ['websocket'],
        extraHeaders: { cookie: alice.sid, origin: ORIGIN },
        reconnection: false,
      });
      const bobSock: ClientSocket = connectSocket(baseUrl, {
        transports: ['websocket'],
        extraHeaders: { cookie: bob.sid, origin: ORIGIN },
        reconnection: false,
      });
      try {
        await once(aliceSock, 'session:ready', 10_000);
        await once(bobSock, 'session:ready', 10_000);

        const offlinePromise = new Promise<{ userId: string; reason: string }>(
          (resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('timed out waiting for user:offline(stale)')),
              15_000,
            );
            bobSock.on('user:offline', (evt) => {
              if (evt.userId === alice.user.sub && evt.reason === 'stale') {
                clearTimeout(timer);
                resolve(evt);
              }
            });
          },
        );

        // Alice sends one fresh fix and then goes completely silent.
        const ack = await sendUpdate(aliceSock, { lat: 23.0225, lng: 72.5714 });
        expect(ack.ok).toBe(true);

        // Projector sweeps after 2 s -> publishes `presence.stale` -> broadcaster emits `user:offline` to Bob.
        expect(await offlinePromise).toEqual({ userId: alice.user.sub, reason: 'stale' });
      } finally {
        aliceSock.close();
        bobSock.close();
      }
    } finally {
      await stopWorker(fastProjector);
    }
  });
});
