/** Reduces a URL or origin string to `scheme://host[:port]`, or null if it is not a valid URL. */
export function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

export function buildAllowedOrigins(list: string[], appBaseUrl: string): Set<string> {
  const out = new Set<string>();
  for (const item of [...list, appBaseUrl]) {
    const origin = normalizeOrigin(item);
    if (origin) out.add(origin);
  }
  return out;
}

/**
 * Browsers always send Origin on WebSocket upgrades and cross-site POSTs, and cookies ride
 * along with them. Checking it against an allow-list stops other sites from using a logged-in
 * user's cookie (cross-site WebSocket hijacking / CSRF). A missing Origin is refused.
 */
export function isAllowedOrigin(origin: string | undefined, allowed: Set<string>): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  return normalized !== null && allowed.has(normalized);
}

// Control characters (tab, newline, ...) and backslash. Browsers delete tab/CR/LF when they parse
// a URL and treat "\" like "/", so "/\t/evil.com" becomes "//evil.com" (a different site).
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\x00-\x1F\x7F\\]/;

/**
 * Only allow redirects back to a path on this site (blocks open-redirect via ?returnTo=).
 * Two layers: reject anything the browser could reinterpret, then resolve the value like a
 * browser would and insist it stays on the same origin.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/';
  if (UNSAFE_CHARS.test(value)) return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const base = new URL('http://returnto.invalid');
    const resolved = new URL(value, base);
    if (resolved.origin !== base.origin) return '/';
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return '/';
  }
}
