import { hashUserId, type GatewayMetrics } from '@llt/observability';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { encryptSecret } from '../crypto.js';
import type { GatewayDatabase } from '../db/postgres.js';
import { isAllowedOrigin, safeReturnTo } from '../http/origin.js';
import type { SessionRecord, SessionStore } from '../session/session-store.js';
import type { OidcProvider } from './oidc.js';

export interface CookieNames {
  session: string;
  loginState: string;
}

export interface RouteRateLimit {
  max: number;
  timeWindow: number;
}

export interface AuthRoutesDeps {
  store: SessionStore;
  oidc: OidcProvider;
  db?: GatewayDatabase;
  defaultIssuer?: string;
  /** Deadline (ms) before logging WARN on a hung background `upsertUser` call (default 500 ms). */
  upsertTimeoutMs?: number;
  logger: Logger;
  appBaseUrl: string;
  allowedOrigins: Set<string>;
  cookieNames: CookieNames;
  secureCookies: boolean;
  sessionMaxAgeMs: number;
  encryptionKey: string;
  /** Optional Redis-backed HTTP rate limit applied via `@fastify/rate-limit`. */
  rateLimit?: RouteRateLimit;
  metrics?: Pick<GatewayMetrics, 'authCallbacksTotal'>;
  /** Called after logout so the socket layer can tell that session's sockets and close them. */
  onSessionEnded: (roomId: string) => void;
}

/** Reads the session for an HTTP request, or null. Slides the idle timeout. */
export async function sessionFromRequest(
  request: FastifyRequest,
  store: SessionStore,
  cookieName: string,
): Promise<{ id: string; record: SessionRecord } | null> {
  const id = request.cookies[cookieName];
  if (!id) return null;
  const record = await store.get(id);
  return record ? { id, record } : null;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const { store, oidc, logger, cookieNames } = deps;

  const baseCookie = {
    httpOnly: true, // page JavaScript cannot read it
    secure: deps.secureCookies,
    sameSite: 'lax' as const, // still sent on the top-level redirect back from the IdP
    path: '/', // and no Domain attribute: required for the __Host- prefix
  };

  const ipRateLimitConfig = deps.rateLimit
    ? {
        config: {
          rateLimit: {
            max: deps.rateLimit.max,
            timeWindow: deps.rateLimit.timeWindow,
            keyGenerator: (req: FastifyRequest) => `rl:http:auth:ip:${req.ip}`,
          },
        },
      }
    : {};

  const userRateLimitConfig = deps.rateLimit
    ? {
        config: {
          rateLimit: {
            max: deps.rateLimit.max,
            timeWindow: deps.rateLimit.timeWindow,
            keyGenerator: (req: FastifyRequest) => {
              const sid = req.cookies[cookieNames.session];
              return sid ? `rl:http:auth:sid:${store.roomId(sid)}` : `rl:http:auth:ip:${req.ip}`;
            },
          },
        },
      }
    : {};

  // Step 1: send the browser to the identity provider.
  app.get(
    '/auth/login',
    ipRateLimitConfig,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { returnTo } = request.query as { returnTo?: string };
      try {
        const login = await oidc.startLogin();
        await store.savePending(login.state, {
          codeVerifier: login.codeVerifier,
          nonce: login.nonce,
          returnTo: safeReturnTo(returnTo),
        });
        // Binds this login attempt to THIS browser. Without it, an attacker could start a login
        // themselves and trick a victim into finishing it ("login CSRF").
        reply.setCookie(cookieNames.loginState, login.state, { ...baseCookie, maxAge: 600 });
        return reply.redirect(login.url);
      } catch (err) {
        logger.error({ err: errMessage(err) }, 'could not start login');
        return reply.code(503).send({ error: 'identity_provider_unavailable' });
      }
    },
  );

  // Step 2: the IdP redirects back with ?code=...&state=...
  app.get(
    '/auth/callback',
    ipRateLimitConfig,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const fail = (reason: string) => {
        deps.metrics?.authCallbacksTotal.inc({
          result: reason === 'login_expired' ? 'expired' : 'failed',
        });
        reply.clearCookie(cookieNames.loginState, baseCookie);
        return reply.redirect(`/?error=${reason}`);
      };

      const query = request.query as { state?: string; error?: string };
      if (query.error || !query.state) return fail('login_failed');
      if (request.cookies[cookieNames.loginState] !== query.state) return fail('login_failed');

      const pending = await store.takePending(query.state); // one-time use
      if (!pending) return fail('login_expired');

      try {
        const callbackUrl = new URL(request.url, deps.appBaseUrl);
        const result = await oidc.finishLogin(callbackUrl, {
          state: query.state,
          codeVerifier: pending.codeVerifier,
          nonce: pending.nonce,
        });

        // Mirror user identity into Postgres (`users` table) in the background (NOT awaited on the
        // login redirect path) raced against a short deadline so neither a stopped nor a hung
        // Postgres connection can ever delay or break login (A2 / Exit Check 2).
        if (deps.db) {
          const db = deps.db;
          const upsertDeadlineMs = deps.upsertTimeoutMs ?? 500;
          let timeoutHandle: NodeJS.Timeout | undefined;
          const deadline = new Promise<never>((_resolve, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error(`upsertUser timed out after ${upsertDeadlineMs}ms`)),
              upsertDeadlineMs,
            );
            timeoutHandle.unref();
          });
          void Promise.race([
            db.upsertUser({
              id: result.user.sub,
              issuer: result.issuer ?? deps.defaultIssuer ?? 'unknown',
              displayName: result.user.displayName,
              email: result.user.email,
            }),
            deadline,
          ])
            .catch((dbErr: unknown) => {
              logger.warn(
                { user: hashUserId(result.user.sub), err: errMessage(dbErr) },
                'could not upsert user in postgres at login; session created anyway',
              );
            })
            .finally(() => {
              if (timeoutHandle) clearTimeout(timeoutHandle);
            });
        }

        // A brand-new session id is issued here, after login (prevents session fixation).
        const sessionId = await store.create({
          user: result.user,
          idToken: result.idToken,
          refreshTokenEnc: result.refreshToken
            ? encryptSecret(result.refreshToken, deps.encryptionKey)
            : null,
        });
        reply.clearCookie(cookieNames.loginState, baseCookie);
        reply.setCookie(cookieNames.session, sessionId, {
          ...baseCookie,
          maxAge: Math.floor(deps.sessionMaxAgeMs / 1000),
        });
        deps.metrics?.authCallbacksTotal.inc({ result: 'ok' });
        logger.info({ user: hashUserId(result.user.sub) }, 'user logged in');
        return reply.redirect(pending.returnTo);
      } catch (err) {
        logger.warn({ err: errMessage(err) }, 'login callback failed');
        return fail('login_failed');
      }
    },
  );

  // Who am I? 401 when there is no valid session. The web app uses this to decide what to show.
  app.get('/auth/me', userRateLimitConfig, async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await sessionFromRequest(request, store, cookieNames.session);
    if (!session) return reply.code(401).send({ error: 'unauthenticated' });
    reply.header('Cache-Control', 'no-store');
    return { user: session.record.user };
  });

  // POST + Origin check: a cross-site page cannot log users out (CSRF).
  // Responds with 303 See Other + Location so the browser navigates directly and frontend JS
  // never sees `id_token_hint` in a JSON body (Non-Negotiable Rule #7).
  //
  // WHY a separate encapsulated scope: the web app logs out with a plain HTML
  // <form method="POST">, which sends application/x-www-form-urlencoded. Fastify rejects that
  // content type with 415 unless a parser is registered. Registering the parser only inside this
  // scope keeps every OTHER POST route rejecting form bodies, so a future route that forgets an
  // Origin check is still not reachable by a cross-site HTML form (CSRF defence in depth).
  void app.register(async (logoutScope) => {
    logoutScope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 1024 }, // logout has no fields; refuse large bodies
      (_req, _body, done) => {
        done(null, {}); // the body is never read
      },
    );

    logoutScope.post(
      '/auth/logout',
      userRateLimitConfig,
      async (request: FastifyRequest, reply: FastifyReply) => {
        if (!isAllowedOrigin(request.headers.origin, deps.allowedOrigins)) {
          return reply.code(403).send({ error: 'forbidden_origin' });
        }
        const id = request.cookies[cookieNames.session];
        let idToken: string | null = null;
        if (id) {
          const record = await store.peek(id);
          idToken = record?.idToken ?? null;
          await store.destroy(id);
          deps.onSessionEnded(store.roomId(id));
          if (record) logger.info({ user: hashUserId(record.user.sub) }, 'user logged out');
        }
        reply.clearCookie(cookieNames.session, baseCookie);

        let redirectTo = '/';
        try {
          redirectTo = (await oidc.logoutUrl(idToken)) ?? '/';
        } catch (err) {
          logger.warn({ err: errMessage(err) }, 'could not build provider logout url');
        }
        return reply.code(303).redirect(redirectTo);
      },
    );
  });
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
