import { createLogger } from '@llt/observability';
import fastifyCookie from '@fastify/cookie';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { PendingLogin, SessionRecord, SessionStore } from '../session/session-store.js';
import type { OidcProvider } from './oidc.js';
import { registerAuthRoutes } from './routes.js';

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

describe('auth routes (unit)', () => {
  const ORIGIN = 'http://localhost:5173';
  const RAW_ID_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.secret-id-token-payload.signature';

  it('[A7] POST /auth/logout responds with 303 See Other and Location header, with no token or JSON redirectTo in body', async () => {
    const app = Fastify();
    await app.register(fastifyCookie);
    const store = new FakeSessionStore();
    const sid = await store.create({
      user: { sub: 'alice-sub', displayName: 'Alice' },
      idToken: RAW_ID_TOKEN,
      refreshTokenEnc: null,
    });
    const onSessionEnded = vi.fn();
    const oidc: OidcProvider = {
      startLogin: async () => {
        throw new Error('unused');
      },
      finishLogin: async () => {
        throw new Error('unused');
      },
      logoutUrl: async (idToken) =>
        `http://idp.test/logout?id_token_hint=${encodeURIComponent(idToken ?? '')}`,
    };

    registerAuthRoutes(app, {
      store,
      oidc,
      logger: createLogger({ service: 'test', level: 'silent' }),
      appBaseUrl: 'http://localhost:3000',
      allowedOrigins: new Set([ORIGIN]),
      cookieNames: { session: 'sid', loginState: 'oidc-state' },
      secureCookies: false,
      sessionMaxAgeMs: 3_600_000,
      encryptionKey: '0'.repeat(64),
      onSessionEnded,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: { sid },
      headers: { origin: ORIGIN },
    });

    expect(res.statusCode).toBe(303);
    expect(res.headers['location']).toContain('http://idp.test/logout?id_token_hint=');
    expect(res.body).not.toContain(RAW_ID_TOKEN);
    expect(res.body).not.toContain('redirectTo');
    expect(onSessionEnded).toHaveBeenCalledWith(sid);
  });

  it('[A7] POST /auth/logout accepts browser form submissions with application/x-www-form-urlencoded (not 415)', async () => {
    const app = Fastify();
    await app.register(fastifyCookie);
    const store = new FakeSessionStore();
    const sid = await store.create({
      user: { sub: 'alice-sub', displayName: 'Alice' },
      idToken: RAW_ID_TOKEN,
      refreshTokenEnc: null,
    });
    const onSessionEnded = vi.fn();
    const oidc: OidcProvider = {
      startLogin: async () => {
        throw new Error('unused');
      },
      finishLogin: async () => {
        throw new Error('unused');
      },
      logoutUrl: async (idToken) =>
        `http://idp.test/logout?id_token_hint=${encodeURIComponent(idToken ?? '')}`,
    };

    registerAuthRoutes(app, {
      store,
      oidc,
      logger: createLogger({ service: 'test', level: 'silent' }),
      appBaseUrl: 'http://localhost:3000',
      allowedOrigins: new Set([ORIGIN]),
      cookieNames: { session: 'sid', loginState: 'oidc-state' },
      secureCookies: false,
      sessionMaxAgeMs: 3_600_000,
      encryptionKey: '0'.repeat(64),
      onSessionEnded,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: { sid },
      headers: {
        origin: ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: '',
    });

    expect(res.statusCode).toBe(303);
    expect(res.headers['location']).toContain('http://idp.test/logout?id_token_hint=');
    expect(onSessionEnded).toHaveBeenCalledWith(sid);
  });

  it('[A7] the form-body parser is scoped to /auth/logout: other POST routes still reject form bodies with 415 (CSRF defence in depth)', async () => {
    const app = Fastify();
    await app.register(fastifyCookie);
    const oidc: OidcProvider = {
      startLogin: async () => {
        throw new Error('unused');
      },
      finishLogin: async () => {
        throw new Error('unused');
      },
      logoutUrl: async () => null,
    };

    registerAuthRoutes(app, {
      store: new FakeSessionStore(),
      oidc,
      logger: createLogger({ service: 'test', level: 'silent' }),
      appBaseUrl: 'http://localhost:3000',
      allowedOrigins: new Set([ORIGIN]),
      cookieNames: { session: 'sid', loginState: 'oidc-state' },
      secureCookies: false,
      sessionMaxAgeMs: 3_600_000,
      encryptionKey: '0'.repeat(64),
      onSessionEnded: vi.fn(),
    });
    // Stands in for any POST route added later (e.g. Phase 4) outside the logout scope.
    app.post('/api/some-future-route', async () => ({ ok: true }));

    const formHeaders = { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' };

    const other = await app.inject({
      method: 'POST',
      url: '/api/some-future-route',
      headers: formHeaders,
      payload: 'a=1',
    });
    expect(other.statusCode).toBe(415);

    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: formHeaders,
      payload: '',
    });
    expect(logout.statusCode).toBe(303);

    // Logout has no fields, so an oversized form body is refused rather than buffered.
    const oversized = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: formHeaders,
      payload: 'x='.padEnd(4096, 'x'),
    });
    expect(oversized.statusCode).toBe(413);
  });
});
