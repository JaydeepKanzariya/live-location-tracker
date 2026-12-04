import { SessionUserSchema, type SessionUser } from '@llt/contracts';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { z } from 'zod';

const AuthMeResponseSchema = z.strictObject({
  user: SessionUserSchema,
});

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

export const AUTH_ME_QUERY_KEY = ['auth', 'me'] as const;

export const LOGIN_ERROR_MESSAGES: Record<string, { title: string; detail: string }> = {
  login_failed: {
    title: 'Sign-in could not be completed',
    detail:
      'The identity provider returned an error or cancelled the sign-in request. Try signing in again.',
  },
  login_expired: {
    title: 'Sign-in session expired',
    detail: 'Your sign-in attempt timed out before finishing. Start a fresh sign-in below.',
  },
};

export function parseLoginErrorFromSearch(
  search: string,
): { code: string; title: string; detail: string } | null {
  const params = new URLSearchParams(search);
  const code = params.get('error');
  if (!code) return null;
  const known = LOGIN_ERROR_MESSAGES[code];
  if (known) return { code, ...known };
  return {
    code,
    title: 'Sign-in error',
    detail: 'Unable to complete authentication. Try signing in again.',
  };
}

/**
 * Browser navigation URL for OIDC login. Must be navigated to directly (NOT fetch)
 * because the gateway responds with a 302 redirect to Keycloak.
 */
export function buildLoginUrl(returnTo = '/'): string {
  const safePath = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  return `/auth/login?returnTo=${encodeURIComponent(safePath)}`;
}

/**
 * Fetches the current authenticated session from the gateway BFF.
 * Returns null on 401 (signed out); throws HttpStatusError on unexpected errors.
 * Never exposes tokens — only `{ sub, displayName, email? }`.
 */
export async function fetchMe(signal?: AbortSignal): Promise<SessionUser | null> {
  const res = await fetch('/auth/me', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (res.status === 401) {
    return null;
  }

  if (!res.ok) {
    throw new HttpStatusError(res.status, `Session check failed (${res.status})`);
  }

  const raw: unknown = await res.json();
  const parsed = AuthMeResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Unexpected /auth/me payload');
  }
  return parsed.data.user;
}

/**
 * Calls `/auth/me` ONCE on load and again only when explicitly refetched after `auth:expired`
 * or a 401 response. No polling and no window-focus refetch so we never exhaust the
 * shared anonymous `/auth/*` IP rate-limit bucket (STATUS.md #16).
 */
export function useMe(): UseQueryResult<SessionUser | null, Error> {
  return useQuery({
    queryKey: AUTH_ME_QUERY_KEY,
    queryFn: ({ signal }) => fetchMe(signal),
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    retry: (failureCount, error) => {
      if (
        error instanceof HttpStatusError &&
        (error.status === 401 || error.status === 403 || error.status === 429)
      ) {
        return false;
      }
      return failureCount < 1;
    },
  });
}
