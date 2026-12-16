import { LocationUpdatedEventSchema, type PresenceEntry } from '@llt/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RedisGatewayPresenceStore,
  type GatewayPresenceStore,
} from '../presence/presence-reader.js';
import {
  APP_URL,
  ORIGIN,
  TestEnv,
  cookieHeader,
  once,
  sendUpdate,
  sleep,
  type Pod,
} from './harness.js';

const env = new TestEnv();
let pod: Pod;

beforeAll(async () => {
  await env.start();
  pod = await env.addPod('gateway-1', {}, { sweepIntervalMs: 200 });
});
afterAll(() => env.stop());

const recordsBefore = () => env.records.length;

describe('Phase 1 exit checks', () => {
  describe('[F2] socket handshake auth', () => {
    it('rejects a socket with no session cookie', async () => {
      const s = env.socket(pod, {});
      const err = (await once(s, 'connect_error')) as Error;
      expect(err.message).toBe('unauthorized');
      expect(s.connected).toBe(false);
    });

    it('rejects a socket whose cookie names a session that does not exist', async () => {
      const s = env.socket(pod, { cookie: 'sid=not-a-real-session' });
      expect(((await once(s, 'connect_error')) as Error).message).toBe('unauthorized');
    });

    it('rejects a valid session when the Origin is not on the allow-list (cross-site hijack)', async () => {
      const cookie = await env.login(pod, 'alice');
      const s = env.socket(pod, { cookie, origin: 'https://evil.example' });
      await once(s, 'connect_error');
      expect(s.connected).toBe(false);
    });

    it('rejects a valid session when there is no Origin header at all', async () => {
      const cookie = await env.login(pod, 'alice');
      const s = env.socket(pod, { cookie, origin: null });
      await once(s, 'connect_error');
      expect(s.connected).toBe(false);
    });

    it('accepts a valid session and tells the client who it is, from the server-side session', async () => {
      const cookie = await env.login(pod, 'alice');
      const s = env.socket(pod, { cookie });
      const ready = (await once(s, 'session:ready')) as {
        user: { sub: string; displayName: string };
        settings: { heartbeatMs: number };
      };
      expect(ready.user).toMatchObject({ sub: 'alice-sub', displayName: 'Alice' });
      expect(ready.settings.heartbeatMs).toBe(15_000);
    });
  });

  describe('[F5] location:update', () => {
    it('SPOOFING: a userId in the payload is rejected; a valid update is always attributed to the session user', async () => {
      const cookie = await env.login(pod, 'alice');
      const s = await env.connected(pod, cookie);
      const before = recordsBefore();

      expect(await sendUpdate(s, { userId: 'bob-sub' })).toEqual({
        ok: false,
        code: 'INVALID_PAYLOAD',
      });
      expect(recordsBefore()).toBe(before);

      expect(await sendUpdate(s)).toMatchObject({ ok: true, partition: expect.any(Number) });
      await sleep(50);
      const event = LocationUpdatedEventSchema.parse(JSON.parse(env.records.at(-1)!.value!));
      expect(event.userId).toBe('alice-sub');
      expect(env.records.at(-1)!.key).toBe('alice-sub');
    });

    it('DUPLICATE: the same eventId sent twice produces exactly one record', async () => {
      const cookie = await env.login(pod, 'carol');
      const s = await env.connected(pod, cookie);
      const eventId = crypto.randomUUID();
      const before = recordsBefore();

      const first = await sendUpdate(s, { eventId });
      const second = await sendUpdate(s, { eventId });
      expect(first).toMatchObject({ ok: true, partition: expect.any(Number) });
      expect(second).toEqual({ ok: true, duplicate: true });
      await sleep(50);
      expect(recordsBefore() - before).toBe(1);
    });

    it('DUPLICATE (race): the same eventId from several sockets at the same moment produces one record', async () => {
      const cookie = await env.login(pod, 'dave');
      const sockets = await Promise.all([1, 2, 3, 4].map(() => env.connected(pod, cookie)));
      const eventId = crypto.randomUUID();
      const before = recordsBefore();

      const acks = await Promise.all(sockets.map((s) => sendUpdate(s, { eventId })));
      await sleep(50);
      expect(recordsBefore() - before).toBe(1);

      // Exactly one attempt produced the record. The other three arrived while it was in flight
      // (told to retry, not "duplicate": the first one might have failed) or just after it
      // finished (a true duplicate). Which of the two depends on timing, so accept both.
      expect(acks.filter((a) => a.ok && 'partition' in a)).toHaveLength(1);
      const others = acks.filter((a) => !(a.ok && 'partition' in a));
      expect(others).toHaveLength(3);
      for (const a of others) {
        const duplicate = a.ok && 'duplicate' in a;
        const retryable = !a.ok && a.code === 'UNAVAILABLE' && (a.retryAfterMs ?? 0) > 0;
        expect(duplicate || retryable).toBe(true);
      }

      // Once the first attempt is finished, a retry is a true duplicate and nothing is produced.
      expect(await sendUpdate(sockets[0]!, { eventId })).toEqual({ ok: true, duplicate: true });
      await sleep(50);
      expect(recordsBefore() - before).toBe(1);
    });

    it('RATE LIMIT: 5 updates in a burst -> 3 accepted, 2 RATE_LIMITED with retryAfterMs', async () => {
      const cookie = await env.login(pod, 'erin');
      const s = await env.connected(pod, cookie);
      const before = recordsBefore();

      const acks = [];
      for (let i = 0; i < 5; i++) acks.push(await sendUpdate(s));
      const limited = acks.filter((a) => !a.ok);
      expect(acks.filter((a) => a.ok)).toHaveLength(3);
      expect(limited).toHaveLength(2);
      for (const a of limited) {
        expect(a).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
        expect((a as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
      }
      await sleep(50);
      expect(recordsBefore() - before).toBe(3);
    });

    it("RATE LIMIT: the bucket is shared by all of one user's sockets and tabs", async () => {
      const cookie = await env.login(pod, 'frank');
      const [a, b] = await Promise.all([env.connected(pod, cookie), env.connected(pod, cookie)]);
      const results = [];
      for (let i = 0; i < 3; i++) results.push(await sendUpdate(a));
      for (let i = 0; i < 2; i++) results.push(await sendUpdate(b));
      expect(results.filter((r) => r.ok)).toHaveLength(3);
    });

    it.each([
      ['latitude 91', { lat: 91 }],
      ['longitude 181', { lng: 181 }],
      ['string coordinates', { lat: '23', lng: '72' }],
      ['missing eventId', { eventId: undefined }],
      ['unknown key', { admin: true }],
    ])('INVALID: %s is rejected and nothing is produced', async (_name, override) => {
      const cookie = await env.login(pod, `grace${_name.length}`);
      const s = await env.connected(pod, cookie);
      const before = recordsBefore();
      expect(await sendUpdate(s, override)).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });
      await sleep(30);
      expect(recordsBefore()).toBe(before);
    });

    it('INVALID: a 10 KB payload closes the socket and nothing is produced', async () => {
      const cookie = await env.login(pod, 'heidi');
      const s = await env.connected(pod, cookie);
      const before = recordsBefore();
      const closed = once(s, 'disconnect');
      s.emit('location:update', { eventId: crypto.randomUUID(), pad: 'x'.repeat(10_240) } as never);
      await closed;
      expect(recordsBefore()).toBe(before);
    });
  });

  describe('sessions', () => {
    it('SESSION EXPIRY on event: after the session disappears, the next update gets SESSION_EXPIRED and the socket is closed', async () => {
      const cookie = await env.login(pod, 'ivan');
      const s = await env.connected(pod, cookie);
      expect(await sendUpdate(s)).toMatchObject({ ok: true });

      const expired = once(s, 'auth:expired');
      const closed = once(s, 'disconnect');
      await env.redis.del(...(await env.redis.keys('sess:*')));
      expect(await sendUpdate(s)).toEqual({ ok: false, code: 'SESSION_EXPIRED' });
      await expired;
      await closed;
      expect(s.connected).toBe(false);
    });

    it('SESSION EXPIRY on sweep: an idle socket is told auth:expired without sending anything', async () => {
      const cookie = await env.login(pod, 'judy');
      const s = await env.connected(pod, cookie);
      const expired = once(s, 'auth:expired', 3_000);
      const closed = once(s, 'disconnect', 3_000);
      // Drop only Judy's session: find the key whose payload belongs to her.
      for (const key of await env.redis.keys('sess:*')) {
        if ((await env.redis.get(key))?.includes('judy-sub')) await env.redis.del(key);
      }
      await expired;
      await closed;
    });

    it('SESSION EXPIRY on handshake: the idle timeout ends a session, and a new login works', async () => {
      const short = await env.addPod('gateway-short', { SESSION_IDLE_TTL_MS: '1000' });
      const cookie = await env.login(short, 'ken');
      await sleep(1_400);
      const s = env.socket(short, { cookie });
      expect(((await once(s, 'connect_error')) as Error).message).toBe('unauthorized');

      const again = await env.login(short, 'ken');
      await env.connected(short, again);
    });

    it('[F1][A7] LOGOUT: POST /auth/logout returns 303 See Other with Location, no token in body, ends session and closes sockets', async () => {
      const cookie = await env.login(pod, 'liam');
      const s = await env.connected(pod, cookie);
      const expired = once(s, 'auth:expired');
      const closed = once(s, 'disconnect');

      const res = await fetch(`${pod.baseUrl}/auth/logout`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie, origin: ORIGIN },
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toContain('http://idp.test/logout');
      const body = await res.text();
      expect(body).not.toContain('id-token-for-liam');
      expect(body).not.toContain('redirectTo');
      await expired;
      await closed;

      const me = await fetch(`${pod.baseUrl}/auth/me`, { headers: { cookie } });
      expect(me.status).toBe(401);
      const s2 = env.socket(pod, { cookie });
      expect(((await once(s2, 'connect_error')) as Error).message).toBe('unauthorized');
    });

    it('LOGOUT: a POST from another site (bad Origin) is refused and the session survives', async () => {
      const cookie = await env.login(pod, 'mia');
      const res = await fetch(`${pod.baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example' },
      });
      expect(res.status).toBe(403);
      expect((await fetch(`${pod.baseUrl}/auth/me`, { headers: { cookie } })).status).toBe(200);

      const noOrigin = await fetch(`${pod.baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { cookie },
      });
      expect(noOrigin.status).toBe(403);
    });
  });

  describe('login flow', () => {
    it('sets a hardened session cookie and keeps tokens out of the browser', async () => {
      const start = await fetch(`${pod.baseUrl}/auth/login`, { redirect: 'manual' });
      expect(start.status).toBe(302);
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cb = await fetch(`${pod.baseUrl}/auth/callback?code=nina&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader(start.headers.getSetCookie()) },
      });
      expect(cb.status).toBe(302);
      const sessionCookie = cb.headers.getSetCookie().find((c) => c.startsWith('sid='))!;
      expect(sessionCookie).toMatch(/HttpOnly/i);
      expect(sessionCookie).toMatch(/SameSite=Lax/i);
      expect(sessionCookie).toMatch(/Path=\//);
      expect(sessionCookie).not.toMatch(/Domain=/i);
      expect(sessionCookie).not.toContain('id-token');
      expect(sessionCookie).not.toContain('refresh-token');

      // The refresh token is stored encrypted, never as plain text.
      const stored = (await env.redis.keys('sess:*')).length
        ? (await Promise.all((await env.redis.keys('sess:*')).map((k) => env.redis.get(k)))).join()
        : '';
      expect(stored).toContain('nina-sub');
      expect(stored).not.toContain('refresh-token-for-nina');
    });

    it('refuses a callback whose state cookie does not match (login CSRF)', async () => {
      const victim = await fetch(`${pod.baseUrl}/auth/login`, { redirect: 'manual' });
      const attacker = await fetch(`${pod.baseUrl}/auth/login`, { redirect: 'manual' });
      const attackerState = new URL(attacker.headers.get('location')!).searchParams.get('state')!;
      // The victim's browser (their state cookie) finishes the ATTACKER's login.
      const cb = await fetch(`${pod.baseUrl}/auth/callback?code=oscar&state=${attackerState}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader(victim.headers.getSetCookie()) },
      });
      expect(cb.headers.get('location')).toContain('error=login_failed');
      expect(cb.headers.getSetCookie().some((c) => c.startsWith('sid='))).toBe(false);
    });

    it('a login callback can only be used once', async () => {
      const start = await fetch(`${pod.baseUrl}/auth/login`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cookie = cookieHeader(start.headers.getSetCookie());
      const url = `${pod.baseUrl}/auth/callback?code=pat&state=${state}`;
      const first = await fetch(url, { redirect: 'manual', headers: { cookie } });
      const replay = await fetch(url, { redirect: 'manual', headers: { cookie } });
      expect(first.headers.getSetCookie().some((c) => c.startsWith('sid='))).toBe(true);
      expect(replay.headers.get('location')).toContain('error=login_expired');
    });

    it('a failed code exchange redirects with an error and creates no session', async () => {
      const start = await fetch(`${pod.baseUrl}/auth/login`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cb = await fetch(`${pod.baseUrl}/auth/callback?code=bad&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader(start.headers.getSetCookie()) },
      });
      expect(cb.headers.get('location')).toContain('error=login_failed');
      expect(cb.headers.getSetCookie().some((c) => c.startsWith('sid='))).toBe(false);
    });

    it('only redirects back to paths on this site (no open redirect)', async () => {
      for (const [returnTo, expected] of [
        ['/map', '/map'],
        ['https://evil.example/x', '/'],
        ['//evil.example', '/'],
        // Control characters: a browser deletes the tab/newline and reads "//evil.com".
        // The query string "?returnTo=/%09/evil.com" decodes to "/<TAB>/evil.com" on the server.
        ['/\t/evil.com', '/'],
        ['/\n/evil.com', '/'],
        ['/\\evil.com', '/'],
        // The literal text "%09" (encoded twice) stays an ordinary path on this site.
        ['/%09/evil.com', '/%09/evil.com'],
      ] as const) {
        const start = await fetch(
          `${pod.baseUrl}/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
          {
            redirect: 'manual',
          },
        );
        const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
        const cb = await fetch(`${pod.baseUrl}/auth/callback?code=quinn&state=${state}`, {
          redirect: 'manual',
          headers: { cookie: cookieHeader(start.headers.getSetCookie()) },
        });
        expect(cb.headers.get('location')).toBe(expected);
      }
    });
  });

  describe('[F6] broadcast', () => {
    it('an update from alice reaches bob, but not a socket that is not logged in', async () => {
      const [aliceCookie, bobCookie] = await Promise.all([
        env.login(pod, 'rita'),
        env.login(pod, 'sam'),
      ]);
      const rita = await env.connected(pod, aliceCookie);
      const sam = await env.connected(pod, bobCookie);
      const stranger = env.socket(pod, {});
      stranger.on('location:batch', () => {
        throw new Error('an unauthenticated socket received data');
      });

      const batch = once(sam, 'location:batch') as Promise<PresenceEntry[]>;
      await sendUpdate(rita, { lat: 12.5, lng: 77.5 });
      const entries = await batch;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        userId: 'rita-sub',
        displayName: 'Rita',
        lat: 12.5,
        lng: 77.5,
      });
      await sleep(100);
    });

    it('two gateway pods: a user on pod 2 sees updates from a user on pod 1 (each pod has its own consumer group)', async () => {
      const pod1 = await env.addPod('gateway-a');
      const pod2 = await env.addPod('gateway-b');
      const [c1, c2] = await Promise.all([env.login(pod1, 'tess'), env.login(pod2, 'uma')]);
      const tess = await env.connected(pod1, c1);
      const uma = await env.connected(pod2, c2);

      const onPod2 = once(uma, 'location:batch') as Promise<PresenceEntry[]>;
      await sendUpdate(tess, { lat: 1.5, lng: 2.5 });
      expect((await onPod2)[0]).toMatchObject({ userId: 'tess-sub', lat: 1.5 });
    });
  });

  it('health endpoints answer', async () => {
    expect((await fetch(`${pod.baseUrl}/healthz`)).status).toBe(200);
    const ready = await fetch(`${pod.baseUrl}/readyz`);
    expect(ready.status).toBe(200);
  });

  it('sends security headers', async () => {
    const res = await fetch(`${pod.baseUrl}/healthz`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('permissions-policy')).toBe('geolocation=(self)');
    expect(APP_URL).toBeTruthy();
  });
});

describe('production cookies', () => {
  const PROD_URL = 'https://tracker.example.com';
  let prod: Pod;

  beforeAll(async () => {
    prod = await env.addPod('gateway-prod', {
      NODE_ENV: 'production',
      APP_BASE_URL: PROD_URL,
      CORS_ALLOWED_ORIGINS: PROD_URL,
      OIDC_ISSUER_URL: 'https://idp.test/realms/tracker',
      SESSION_SECRET: 'a-long-random-production-secret-for-tests',
      SESSION_ENCRYPTION_KEY: 'ab'.repeat(32),
      OIDC_CLIENT_SECRET: 'real-client-secret',
      DATABASE_URL: 'postgres://prod_user:strong_pw@timescaledb:5432/tracker',
      REDIS_URL: 'redis://:strong_pw@redis:6379',
      KAFKA_BROKERS: 'kafka:29092',
    });
  });

  /** Splits one Set-Cookie header into its name, value and the lower-cased attribute list. */
  function parseSetCookie(header: string) {
    const [pair, ...attrs] = header.split(';').map((p) => p.trim());
    const [name, ...value] = pair!.split('=');
    return { name: name!, value: value.join('='), attrs: attrs.map((a) => a.toLowerCase()) };
  }

  function expectHostPrefixAttributes(attrs: string[]) {
    expect(attrs).toContain('secure');
    expect(attrs).toContain('httponly');
    expect(attrs).toContain('samesite=lax');
    expect(attrs).toContain('path=/');
    expect(attrs.some((a) => a.startsWith('domain'))).toBe(false); // __Host- forbids Domain
  }

  it('the login-state cookie is __Host-oidc-state with Secure; HttpOnly; SameSite=Lax; Path=/; no Domain', async () => {
    const start = await fetch(`${prod.baseUrl}/auth/login`, { redirect: 'manual' });
    const cookies = start.headers.getSetCookie().map(parseSetCookie);
    expect(cookies.map((c) => c.name)).toEqual(['__Host-oidc-state']);
    expectHostPrefixAttributes(cookies[0]!.attrs);
  });

  it('the session cookie is __Host-sid with Secure; HttpOnly; SameSite=Lax; Path=/; no Domain', async () => {
    const start = await fetch(`${prod.baseUrl}/auth/login`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${prod.baseUrl}/auth/callback?code=pat&state=${state}`, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(start.headers.getSetCookie()) },
    });
    expect(cb.status).toBe(302);
    const cookies = cb.headers.getSetCookie().map(parseSetCookie);
    const session = cookies.find((c) => c.name === '__Host-sid');
    expect(session).toBeDefined();
    expect(session!.value.length).toBeGreaterThan(20);
    expectHostPrefixAttributes(session!.attrs);
    // And the plain development names are not used at all in production.
    expect(cookies.some((c) => c.name === 'sid' || c.name === 'oidc-state')).toBe(false);
    // The login-state cookie is cleared with the same attributes the browser needs to match it.
    const cleared = cookies.find((c) => c.name === '__Host-oidc-state');
    expect(cleared).toBeDefined();
    expectHostPrefixAttributes(cleared!.attrs);
  });

  it('only the production origin is allowed on sockets (the development origin is not)', async () => {
    const start = await fetch(`${prod.baseUrl}/auth/login`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${prod.baseUrl}/auth/callback?code=pat&state=${state}`, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(start.headers.getSetCookie()) },
    });
    const sid = cookieHeader(cb.headers.getSetCookie())
      .split('; ')
      .find((c) => c.startsWith('__Host-sid='))!;

    const allowed = env.socket(prod, { cookie: sid, origin: PROD_URL });
    expect(((await once(allowed, 'session:ready')) as { user: { sub: string } }).user.sub).toBe(
      'pat-sub',
    );

    const dev = env.socket(prod, { cookie: sid, origin: ORIGIN });
    await once(dev, 'connect_error');
    expect(dev.connected).toBe(false);
  });
});

describe('graceful shutdown', () => {
  it('readyz goes 503, clients get server:draining, then sockets are closed', async () => {
    const draining = await env.addPod('gateway-draining', {}, { drainMs: 400 });
    const cookie = await env.login(draining, 'dana');
    const socket = await env.connected(draining, cookie);
    const warned = once(socket, 'server:draining');
    const closed = once(socket, 'disconnect');

    const stopping = draining.gateway.stop();
    await warned; // clients are told first...
    expect(socket.connected).toBe(true); // ...and are not cut off immediately
    // The server keeps answering during the drain, but says it is no longer ready.
    const ready = await fetch(`${draining.baseUrl}/readyz`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({ status: 'draining' });

    await closed;
    await stopping;
  });
});

describe('Phase 2 gateway checks (plausibility, snapshot, sharing:stop, disconnect grace)', () => {
  it('[F5] PLAUSIBILITY: normal movement passes, teleport > 300 m/s is rejected over a real socket', async () => {
    const cookie = await env.login(pod, 'uri');
    const s = await env.connected(pod, cookie);
    expect(await sendUpdate(s, { lat: 23.0225, lng: 72.5714 })).toMatchObject({ ok: true });
    // ~22 m step -> plausible
    expect(await sendUpdate(s, { lat: 23.0227, lng: 72.5714 })).toMatchObject({ ok: true });
    // Teleport ~440 km to Mumbai -> rejected before Kafka
    const before = recordsBefore();
    expect(await sendUpdate(s, { lat: 19.076, lng: 72.8777 })).toEqual({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });
    await sleep(50);
    expect(recordsBefore()).toBe(before);
  });

  it('[A3] ERASURE reaches live presence: DELETE clears presence keys in Redis and writes the offline tombstone at the erase time', async () => {
    const now = Date.now();
    const eraseMs = now + 7;
    const erasePod = await env.addPod(
      'gateway-erase-presence',
      {},
      {
        db: {
          upsertUser: async () => {},
          getUserHistory: async () => [],
          deleteUserHistory: async () => ({ deletedRows: 3, erasedAt: new Date(eraseMs) }),
          close: async () => {},
        },
      },
    );
    await env.redis.geoadd('presence:geo', 72.58, 23.03, 'erasee-sub');
    await env.redis.zadd('presence:lastseen', String(now - 1_000), 'erasee-sub');
    await env.redis.hset('presence:user:erasee-sub', {
      userId: 'erasee-sub',
      receivedAt: String(now),
    });

    const cookie = await env.login(erasePod, 'erasee');
    const res = await fetch(`${erasePod.baseUrl}/api/locations/history`, {
      method: 'DELETE',
      headers: { cookie, origin: ORIGIN },
    });
    expect(res.status).toBe(200);

    expect(await env.redis.exists('presence:user:erasee-sub')).toBe(0);
    expect(await env.redis.zscore('presence:geo', 'erasee-sub')).toBeNull();
    expect(await env.redis.zscore('presence:lastseen', 'erasee-sub')).toBeNull();
    expect(Number(await env.redis.get('presence:offline:erasee-sub'))).toBe(eraseMs);
    const ttl = await env.redis.ttl('presence:offline:erasee-sub');
    expect(ttl).toBeGreaterThan(60);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it('[F7] SNAPSHOT: a newly connected socket receives live presence from Redis (excluding stale entries)', async () => {
    const now = Date.now();
    const freshId = crypto.randomUUID();
    await env.redis.zadd('presence:lastseen', String(now - 2_000), 'victor-sub');
    await env.redis.hset('presence:user:victor-sub', {
      userId: 'victor-sub',
      displayName: 'Victor',
      lat: '23.03',
      lng: '72.58',
      accuracyM: '6',
      headingDeg: '',
      speedMps: '',
      occurredAt: String(now - 2_050),
      receivedAt: String(now - 2_000),
      eventId: freshId,
      source: 'gps',
      partition: '0',
      offset: '9',
    });
    // Stale entry (> 30 s old) must NOT appear in snapshot
    await env.redis.zadd('presence:lastseen', String(now - 45_000), 'ancient-sub');

    const cookie = await env.login(pod, 'wendy');
    const s = env.socket(pod, { cookie });
    const snapshot = (await once(s, 'presence:snapshot')) as PresenceEntry[];
    expect(snapshot.some((e) => e.userId === 'victor-sub' && e.lat === 23.03)).toBe(true);
    expect(snapshot.some((e) => e.userId === 'ancient-sub')).toBe(false);
  });

  it('[F7] SHARING STOP: emitting sharing:stop publishes presence.offline and broadcasts user:offline', async () => {
    const [c1, c2] = await Promise.all([env.login(pod, 'xena'), env.login(pod, 'yuri')]);
    const xena = await env.connected(pod, c1);
    const yuri = await env.connected(pod, c2);

    expect(await sendUpdate(xena)).toMatchObject({ ok: true });
    const offlinePromise = once(yuri, 'user:offline') as Promise<{
      userId: string;
      reason: string;
    }>;
    xena.emit('sharing:stop', {});
    expect(await offlinePromise).toEqual({ userId: 'xena-sub', reason: 'stopped' });
  });

  it('[F7] DISCONNECT GRACE (plan test 7): reload within grace emits NO offline; closing the last socket emits offline after grace', async () => {
    const gracePod = await env.addPod('gateway-grace', {}, { disconnectGraceMs: 250 });
    try {
      const [zoeCookie, watcherCookie] = await Promise.all([
        env.login(gracePod, 'zoe'),
        env.login(gracePod, 'watcher'),
      ]);
      const watcher = await env.connected(gracePod, watcherCookie);
      const offlineEvents: { userId: string; reason: string }[] = [];
      watcher.on('user:offline', (evt) => {
        if (evt.userId === 'zoe-sub') offlineEvents.push(evt);
      });

      // 1. Zoe shares on tab1, then reloads (disconnects tab1, connects tab2 within 250 ms grace)
      const tab1 = await env.connected(gracePod, zoeCookie);
      expect(await sendUpdate(tab1)).toMatchObject({ ok: true });
      tab1.close();
      await sleep(60);
      const tab2 = await env.connected(gracePod, zoeCookie);
      expect(await sendUpdate(tab2, { lat: 23.0226, lng: 72.5714 })).toMatchObject({ ok: true });

      // Wait well past the 250 ms grace timer from tab1 -> still online!
      await sleep(400);
      expect(offlineEvents).toHaveLength(0);

      // 2. Now Zoe closes her only remaining tab and does NOT return -> offline after grace!
      const offlineReceived = new Promise<{ userId: string; reason: string }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for zoe-sub offline')),
          3_000,
        );
        const handler = (evt: { userId: string; reason: string }) => {
          if (evt.userId === 'zoe-sub') {
            clearTimeout(timer);
            watcher.off('user:offline', handler);
            resolve(evt);
          }
        };
        watcher.on('user:offline', handler);
      });
      tab2.close();
      expect(await offlineReceived).toEqual({ userId: 'zoe-sub', reason: 'disconnected' });
    } finally {
      await gracePod.gateway.stop();
    }
  });

  it('DB OUTAGE / HUNG AT LOGIN (A2): login completes immediately even when Postgres upsert rejects or never resolves', async () => {
    const brokenDbPod = await env.addPod(
      'gateway-broken-db',
      {},
      {
        db: {
          upsertUser: async () => {
            throw new Error('ECONNREFUSED 127.0.0.1:5432');
          },
          getUserHistory: async () => [],
          deleteUserHistory: async () => ({ deletedRows: 0, erasedAt: new Date() }),
          close: async () => {},
        },
      },
    );
    const cookie = await env.login(brokenDbPod, 'survivor');
    expect(cookie).toContain('sid=');
    expect((await fetch(`${brokenDbPod.baseUrl}/auth/me`, { headers: { cookie } })).status).toBe(
      200,
    );

    // Hung DB stub whose `upsertUser` NEVER resolves: login must still complete well within 500 ms!
    const hungDbPod = await env.addPod(
      'gateway-hung-db',
      {},
      {
        db: {
          upsertUser: () => new Promise<void>(() => {}),
          getUserHistory: async () => [],
          deleteUserHistory: async () => ({ deletedRows: 0, erasedAt: new Date() }),
          close: async () => {},
        },
      },
    );
    const startedAt = Date.now();
    const hungCookie = await env.login(hungDbPod, 'fastlogin');
    const elapsedMs = Date.now() - startedAt;
    expect(hungCookie).toContain('sid=');
    expect(elapsedMs).toBeLessThan(500);
    expect(
      (await fetch(`${hungDbPod.baseUrl}/auth/me`, { headers: { cookie: hungCookie } })).status,
    ).toBe(200);
    // Let the 500 ms background deadline fire and clean up its timer cleanly
    await sleep(550);
  });

  it('SOCKET HEARTBEAT TTL: long-lived tab survives past socket TTL while a second tab opens and closes', async () => {
    const shortTtlStore = new RedisGatewayPresenceStore(env.redis, 500);
    const hbPod = await env.addPod(
      'gateway-socket-hb',
      {},
      {
        presence: shortTtlStore,
        socketHeartbeatIntervalMs: 80,
        disconnectGraceMs: 150,
      },
    );
    try {
      const [tabCookie, watcherCookie] = await Promise.all([
        env.login(hbPod, 'longlived'),
        env.login(hbPod, 'hbwatcher'),
      ]);
      const watcher = await env.connected(hbPod, watcherCookie);
      const offlineEvents: { userId: string; reason: string }[] = [];
      watcher.on('user:offline', (evt) => {
        if (evt.userId === 'longlived-sub') offlineEvents.push(evt);
      });

      // Tab 1 connects and stays open well past the 500 ms socket TTL (750 ms).
      const tab1 = await env.connected(hbPod, tabCookie);
      expect(await sendUpdate(tab1)).toMatchObject({ ok: true });
      await sleep(750);

      // Tab 2 connects, shares, and disconnects: Tab 1's heartbeat kept its lease alive,
      // so closing Tab 2 must NOT drop the count to 0 or publish user:offline.
      const tab2 = await env.connected(hbPod, tabCookie);
      expect(await sendUpdate(tab2, { lat: 23.0226, lng: 72.5714 })).toMatchObject({ ok: true });
      tab2.close();
      await sleep(300);
      expect(await shortTtlStore.getSocketCount('longlived-sub')).toBe(1);
      expect(offlineEvents).toHaveLength(0);

      // Now Tab 1 closes -> count reaches 0 -> user:offline fires after grace.
      const offlineReceived = once(watcher, 'user:offline', 3_000);
      tab1.close();
      expect(await offlineReceived).toEqual({ userId: 'longlived-sub', reason: 'disconnected' });
      expect(await shortTtlStore.getSocketCount('longlived-sub')).toBe(0);
    } finally {
      await hbPod.gateway.stop();
    }
  });

  it('SOCKET FAILED REGISTER: a failed registerSocket on connect does NOT call unregisterSocket or steal another live socket count', async () => {
    const inner = new RedisGatewayPresenceStore(env.redis, 60_000);
    let registerCalls = 0;
    const unregisterSpy = vi.fn((userId: string, socketId: string, nowMs?: number) =>
      inner.unregisterSocket(userId, socketId, nowMs),
    );
    const flakyStore: GatewayPresenceStore = {
      getSnapshot: (nowMs, staleAfterMs) => inner.getSnapshot(nowMs, staleAfterMs),
      registerSocket: async (userId, socketId, nowMs) => {
        if (userId === 'flaky-sub') {
          registerCalls += 1;
          if (registerCalls === 2) {
            throw new Error('redis transient write failure');
          }
        }
        return inner.registerSocket(userId, socketId, nowMs);
      },
      refreshSockets: (entries, nowMs) => inner.refreshSockets(entries, nowMs),
      unregisterSocket: unregisterSpy,
      getSocketCount: (userId, nowMs) => inner.getSocketCount(userId, nowMs),
      clearPresence: (userId, offlineAtMs) => inner.clearPresence(userId, offlineAtMs),
    };

    const flakyPod = await env.addPod(
      'gateway-flaky-sock',
      {},
      {
        presence: flakyStore,
        socketHeartbeatIntervalMs: 60_000,
        disconnectGraceMs: 150,
      },
    );
    const [flakyCookie, watcherCookie] = await Promise.all([
      env.login(flakyPod, 'flaky'),
      env.login(flakyPod, 'flakywatcher'),
    ]);
    const watcher = await env.connected(flakyPod, watcherCookie);
    const offlineEvents: { userId: string; reason: string }[] = [];
    watcher.on('user:offline', (evt) => {
      if (evt.userId === 'flaky-sub') offlineEvents.push(evt);
    });

    // Socket 1 registers normally (count = 1).
    const s1 = await env.connected(flakyPod, flakyCookie);
    expect(await sendUpdate(s1)).toMatchObject({ ok: true });
    expect(await inner.getSocketCount('flaky-sub')).toBe(1);

    // Socket 2 connects while registerSocket throws, shares, then disconnects.
    const s2 = await env.connected(flakyPod, flakyCookie);
    expect(await sendUpdate(s2, { lat: 23.0226, lng: 72.5714 })).toMatchObject({ ok: true });
    s2.close();
    await sleep(250);

    // Unregister must NOT have been called for s2, s1's count stays 1, and no offline fired!
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(await inner.getSocketCount('flaky-sub')).toBe(1);
    expect(offlineEvents).toHaveLength(0);

    s1.close();
    await sleep(50);
  });

  it('[F4][C3] session:ready includes sendIntervalMs: 3000 and minIntervalMs: 1000', async () => {
    const cookie = await env.login(pod, 'timings');
    const s = env.socket(pod, { cookie });
    const ready = (await once(s, 'session:ready')) as {
      user: { sub: string };
      settings: { sendIntervalMs: number; minIntervalMs: number; heartbeatMs: number };
    };
    expect(ready.settings.sendIntervalMs).toBe(3_000);
    expect(ready.settings.minIntervalMs).toBe(1_000);
    expect(ready.settings.heartbeatMs).toBe(15_000);
    s.close();
  });

  it('[A6] SHARING STOP GUARD: a non-sharing socket sending sharing:stop 100x publishes 0 events; a sharing socket sending it 2x publishes 1', async () => {
    const presenceRecords: string[] = [];
    await env.bus.subscribe(
      { groupId: `a6-check-${crypto.randomUUID()}`, topics: ['presence-events'] },
      async (m) => {
        if (m.key === 'silent-sub' || m.key === 'sharer-sub') {
          presenceRecords.push(m.key);
        }
      },
    );

    const [silentCookie, sharerCookie] = await Promise.all([
      env.login(pod, 'silent'),
      env.login(pod, 'sharer'),
    ]);
    const silentSocket = await env.connected(pod, silentCookie);
    for (let i = 0; i < 100; i += 1) {
      silentSocket.emit('sharing:stop', {});
    }
    await sleep(150);
    expect(presenceRecords.filter((k) => k === 'silent-sub')).toHaveLength(0);

    const sharerSocket = await env.connected(pod, sharerCookie);
    expect(await sendUpdate(sharerSocket)).toMatchObject({ ok: true });
    sharerSocket.emit('sharing:stop', {});
    sharerSocket.emit('sharing:stop', {});
    await sleep(150);
    expect(presenceRecords.filter((k) => k === 'sharer-sub')).toHaveLength(1);

    silentSocket.close();
    sharerSocket.close();
  });

  it('[A8] HTTP & SOCKET RATE LIMITING: flooding /auth/login returns 429 with no extra Redis pending keys; socket handshake flood returns rate_limited', async () => {
    // Clear any existing rate-limit and pending keys so counts are exact
    const existingRl = await env.redis.keys('*rl:http:auth:*');
    if (existingRl.length > 0) await env.redis.del(...existingRl);
    const existingWs = await env.redis.keys('rl:ws:*');
    if (existingWs.length > 0) await env.redis.del(...existingWs);

    const rlPod = await env.addPod('gateway-rl', {
      RATE_LIMIT_AUTH_MAX: '3',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
      RATE_LIMIT_SOCKET_HANDSHAKE_MAX: '2',
      RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS: '60000',
    });
    try {
      const pendingBefore = (await env.redis.keys('oidc:pending:*')).length;
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${rlPod.baseUrl}/auth/login`, { redirect: 'manual' });
        expect(res.status).toBe(302);
      }
      const pendingAfter3 = (await env.redis.keys('oidc:pending:*')).length;
      expect(pendingAfter3 - pendingBefore).toBe(3);

      // 4th request exceeds limit -> 429 and NO extra pending-login key written to Redis!
      const blocked = await fetch(`${rlPod.baseUrl}/auth/login`, { redirect: 'manual' });
      expect(blocked.status).toBe(429);
      const pendingAfter4 = (await env.redis.keys('oidc:pending:*')).length;
      expect(pendingAfter4).toBe(pendingAfter3);

      // Socket.IO handshake per-IP limit: 2 attempts allowed (rejected as unauthorized, consuming
      // the 2 tokens), 3rd attempt rejected with `rate_limited` before session lookup.
      const c1 = env.socket(rlPod, {});
      expect(((await once(c1, 'connect_error')) as Error).message).toBe('unauthorized');
      const c2 = env.socket(rlPod, {});
      expect(((await once(c2, 'connect_error')) as Error).message).toBe('unauthorized');
      const c3 = env.socket(rlPod, {});
      expect(((await once(c3, 'connect_error')) as Error).message).toBe('rate_limited');
    } finally {
      await rlPod.gateway.stop();
    }
  });

  it('[TRUST_PROXY] HTTP rate limit: TRUST_PROXY=true separates buckets by X-Forwarded-For; TRUST_PROXY=false ignores spoofed X-Forwarded-For', async () => {
    const existingRl = await env.redis.keys('*rl:http:auth:*');
    if (existingRl.length > 0) await env.redis.del(...existingRl);

    // 1. TRUST_PROXY=true (behind Caddy): two clients with different X-Forwarded-For get separate buckets.
    const trustedPod = await env.addPod('gateway-tp-on', {
      TRUST_PROXY: 'true',
      RATE_LIMIT_AUTH_MAX: '2',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${trustedPod.baseUrl}/auth/login`, {
          redirect: 'manual',
          headers: { 'x-forwarded-for': '203.0.113.10' },
        });
        expect(res.status).toBe(302);
      }
      // 3rd request from 203.0.113.10 is blocked (429)
      const blockedA = await fetch(`${trustedPod.baseUrl}/auth/login`, {
        redirect: 'manual',
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
      expect(blockedA.status).toBe(429);

      // Different client 203.0.113.20 has its own fresh bucket -> succeeds (302)!
      const allowedB = await fetch(`${trustedPod.baseUrl}/auth/login`, {
        redirect: 'manual',
        headers: { 'x-forwarded-for': '203.0.113.20' },
      });
      expect(allowedB.status).toBe(302);
    } finally {
      await trustedPod.gateway.stop();
    }

    // 2. TRUST_PROXY=false (direct connections): spoofing X-Forwarded-For does NOT escape the bucket.
    const existingRl2 = await env.redis.keys('*rl:http:auth:*');
    if (existingRl2.length > 0) await env.redis.del(...existingRl2);
    const directPod = await env.addPod('gateway-tp-off', {
      TRUST_PROXY: 'false',
      RATE_LIMIT_AUTH_MAX: '2',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${directPod.baseUrl}/auth/login`, {
          redirect: 'manual',
          headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
        });
        expect(res.status).toBe(302);
      }
      // 3rd request with a brand-new spoofed X-Forwarded-For STILL hits the 127.0.0.1 bucket -> 429!
      const spoofed = await fetch(`${directPod.baseUrl}/auth/login`, {
        redirect: 'manual',
        headers: { 'x-forwarded-for': '198.51.100.99' },
      });
      expect(spoofed.status).toBe(429);
    } finally {
      await directPod.gateway.stop();
    }
  });

  it('[TRUST_PROXY] Socket handshake rate limit: TRUST_PROXY=true separates buckets by X-Forwarded-For; TRUST_PROXY=false ignores spoofed X-Forwarded-For', async () => {
    const existingWs = await env.redis.keys('rl:ws:*');
    if (existingWs.length > 0) await env.redis.del(...existingWs);

    // 1. TRUST_PROXY=true: different X-Forwarded-For clients get separate handshake buckets.
    const trustedPod = await env.addPod('gateway-ws-tp-on', {
      TRUST_PROXY: 'true',
      RATE_LIMIT_SOCKET_HANDSHAKE_MAX: '2',
      RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS: '60000',
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const s = env.socket(trustedPod, { headers: { 'x-forwarded-for': '203.0.113.30' } });
        expect(((await once(s, 'connect_error')) as Error).message).toBe('unauthorized');
      }
      const blockedA = env.socket(trustedPod, { headers: { 'x-forwarded-for': '203.0.113.30' } });
      expect(((await once(blockedA, 'connect_error')) as Error).message).toBe('rate_limited');

      // Different client 203.0.113.40 gets its own bucket -> reaches auth check (`unauthorized`), not `rate_limited`!
      const allowedB = env.socket(trustedPod, { headers: { 'x-forwarded-for': '203.0.113.40' } });
      expect(((await once(allowedB, 'connect_error')) as Error).message).toBe('unauthorized');
    } finally {
      await trustedPod.gateway.stop();
    }

    // 2. TRUST_PROXY=false: spoofing X-Forwarded-For does NOT escape the 127.0.0.1 bucket.
    const existingWs2 = await env.redis.keys('rl:ws:*');
    if (existingWs2.length > 0) await env.redis.del(...existingWs2);
    const directPod = await env.addPod('gateway-ws-tp-off', {
      TRUST_PROXY: 'false',
      RATE_LIMIT_SOCKET_HANDSHAKE_MAX: '2',
      RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS: '60000',
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const s = env.socket(directPod, {
          headers: { 'x-forwarded-for': `198.51.100.${i + 10}` },
        });
        expect(((await once(s, 'connect_error')) as Error).message).toBe('unauthorized');
      }
      const spoofed = env.socket(directPod, { headers: { 'x-forwarded-for': '198.51.100.77' } });
      expect(((await once(spoofed, 'connect_error')) as Error).message).toBe('rate_limited');
    } finally {
      await directPod.gateway.stop();
    }
  });

  it('[#6] pipelined refreshSockets refreshes 1,000 socket leases faster than sequential registerSocket calls', async () => {
    const store = new RedisGatewayPresenceStore(env.redis, 60_000);
    const entries = Array.from({ length: 1_000 }, (_, i) => ({
      userId: `bench-user-${i}`,
      socketId: `bench-sock-${i}`,
    }));
    const nowMs = Date.now();

    const seqStart = performance.now();
    for (const entry of entries) {
      await store.registerSocket(entry.userId, entry.socketId, nowMs);
    }
    const seqMs = performance.now() - seqStart;

    const pipeStart = performance.now();
    const ok = await store.refreshSockets(entries, nowMs + 1_000);
    const pipeMs = performance.now() - pipeStart;

    expect(ok).toHaveLength(1_000);
    expect(ok.every(Boolean)).toBe(true);
    expect(await store.getSocketCount('bench-user-0', nowMs + 1_500)).toBe(1);
    expect(await store.getSocketCount('bench-user-999', nowMs + 1_500)).toBe(1);
    expect(pipeMs).toBeLessThan(seqMs);

    // Clean up benchmark keys so later tests stay fast.
    const keys = await env.redis.keys('presence:sockets:bench-user-*');
    if (keys.length > 0) await env.redis.del(...keys);
  });

  it('[#7] mid-heartbeat disconnect race: socket disconnecting while refreshSockets is in flight is immediately unregistered and emits presence.offline', async () => {
    const inner = new RedisGatewayPresenceStore(env.redis, 60_000);
    let releaseRefresh!: () => void;
    let refreshEntered!: () => void;
    const refreshEnteredPromise = new Promise<void>((resolve) => {
      refreshEntered = resolve;
    });
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let gatedOnce = false;

    const gatedStore: GatewayPresenceStore = {
      getSnapshot: (nowMs, staleAfterMs) => inner.getSnapshot(nowMs, staleAfterMs),
      registerSocket: (userId, socketId, nowMs) => inner.registerSocket(userId, socketId, nowMs),
      refreshSockets: async (entries, nowMs) => {
        if (!gatedOnce && entries.some((e) => e.userId === 'race-sub')) {
          gatedOnce = true;
          refreshEntered();
          await refreshGate;
        }
        return inner.refreshSockets(entries, nowMs);
      },
      unregisterSocket: (userId, socketId, nowMs) =>
        inner.unregisterSocket(userId, socketId, nowMs),
      getSocketCount: (userId, nowMs) => inner.getSocketCount(userId, nowMs),
      clearPresence: (userId, offlineAtMs) => inner.clearPresence(userId, offlineAtMs),
    };

    const racePod = await env.addPod(
      'gateway-race-7',
      {},
      {
        presence: gatedStore,
        socketHeartbeatIntervalMs: 60,
        disconnectGraceMs: 120,
      },
    );
    try {
      const [raceCookie, watcherCookie] = await Promise.all([
        env.login(racePod, 'race'),
        env.login(racePod, 'racewatcher'),
      ]);
      const watcher = await env.connected(racePod, watcherCookie);
      const offlinePromise = new Promise<{ userId: string; reason: string }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for user:offline')),
          4_000,
        );
        watcher.on('user:offline', (evt) => {
          if (evt.userId === 'race-sub') {
            clearTimeout(timer);
            resolve(evt);
          }
        });
      });

      const s = await env.connected(racePod, raceCookie);
      expect(await sendUpdate(s)).toMatchObject({ ok: true });

      // Wait until the heartbeat pass has captured `s` and is mid-flight inside `refreshSockets`.
      await refreshEnteredPromise;
      // Disconnect `s` WHILE `refreshSockets` is still in flight, then let `refreshSockets` finish.
      s.close();
      await sleep(30);
      releaseRefresh();

      const offlineEvt = await offlinePromise;
      expect(offlineEvt).toEqual({ userId: 'race-sub', reason: 'disconnected' });
      expect(await inner.getSocketCount('race-sub')).toBe(0);
      watcher.close();
    } finally {
      await racePod.gateway.stop();
    }
  });

  it('[#11] Socket.IO Redis adapter: cross-pod logout expires immediately, live location stays local (Rule 1), and rolling drain leaves peer pod undisturbed', async () => {
    // Use isolated InMemoryEventBuses per pod so ONLY the Socket.IO Redis adapter connects them.
    // This proves live location fan-out NEVER leaks over the Redis adapter (Rule 1).
    const podA = await env.addPod(
      'gateway-adapter-a',
      { SOCKET_REDIS_ADAPTER: 'true' },
      { sweepIntervalMs: 60_000, flushIntervalMs: 60_000, drainMs: 50 },
    );
    const podB = await env.addPod(
      'gateway-adapter-b',
      { SOCKET_REDIS_ADAPTER: 'true' },
      { sweepIntervalMs: 60_000, flushIntervalMs: 60_000, drainMs: 0 },
    );
    try {
      // Allow Redis pub/sub subscriptions on both adapters to settle.
      await sleep(150);

      const [aliceCookie, bobCookie] = await Promise.all([
        env.login(podA, 'adapteralice'),
        env.login(podB, 'adapterbob'),
      ]);

      // Alice connects to pod B, then logs out on pod A -> pod B socket must expire immediately (< 1 s).
      const aliceOnB = await env.connected(podB, aliceCookie);
      const expiredPromise = once(aliceOnB, 'auth:expired', 2_000);
      const logoutRes = await fetch(`${podA.baseUrl}/auth/logout`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: aliceCookie, origin: ORIGIN },
      });
      expect(logoutRes.status).toBe(303);
      await expiredPromise;

      // Rule 1 + rolling drain: Bob connects to pod B, a peer connects to pod A.
      const bobOnB = await env.connected(podB, bobCookie);
      const bobBatches: unknown[] = [];
      let bobSawDraining = false;
      bobOnB.on('location:batch', (batch) => bobBatches.push(batch));
      bobOnB.on('server:draining', () => {
        bobSawDraining = true;
      });

      const carolCookie = await env.login(podA, 'adaptercarol');
      const carolOnA = await env.connected(podA, carolCookie);
      const carolBatches: unknown[] = [];
      carolOnA.on('location:batch', (batch) => carolBatches.push(batch));

      // Inject directly into podA's broadcaster pending map via Kafka and flush ONLY podA.
      // Because Broadcaster uses `io.local.to(...)`, Carol on pod A gets the batch while Bob on
      // pod B does NOT get a duplicate over the Socket.IO Redis adapter (pod B hasn't flushed).
      expect(await sendUpdate(carolOnA, { lat: 23.025, lng: 72.575 })).toMatchObject({ ok: true });
      podA.gateway.broadcaster.flush();
      await sleep(150);
      expect(carolBatches.length).toBeGreaterThanOrEqual(1);
      expect(bobBatches).toHaveLength(0);

      // Rolling drain of pod A: Carol on pod A sees server:draining, Bob on pod B stays connected.
      const carolDraining = once(carolOnA, 'server:draining', 2_000);
      await podA.gateway.stop();
      await carolDraining;
      await sleep(100);
      expect(bobSawDraining).toBe(false);
      expect(bobOnB.connected).toBe(true);
      bobOnB.close();
    } finally {
      await podA.gateway.stop().catch(() => undefined);
      await podB.gateway.stop().catch(() => undefined);
    }
  });
});
