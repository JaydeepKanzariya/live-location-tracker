import { describe, expect, it } from 'vitest';
import { buildLoginUrl, parseLoginErrorFromSearch } from '../api/auth.js';
import { computeReconnectDelayMs } from './socket.js';

describe('auth helpers & socket reconnect backoff', () => {
  it('parses login_failed and login_expired query errors into clear user copy', () => {
    const failed = parseLoginErrorFromSearch('?error=login_failed');
    expect(failed?.code).toBe('login_failed');
    expect(failed?.title).toMatch(/could not be completed/i);

    const expired = parseLoginErrorFromSearch('?error=login_expired');
    expect(expired?.code).toBe('login_expired');
    expect(expired?.title).toMatch(/expired/i);

    expect(parseLoginErrorFromSearch('')).toBeNull();
  });

  it('builds safe relative returnTo login navigation URLs', () => {
    expect(buildLoginUrl('/?view=live')).toBe('/auth/login?returnTo=%2F%3Fview%3Dlive');
    expect(buildLoginUrl('//evil.example')).toBe('/auth/login?returnTo=%2F');
  });

  it('computes exponential reconnect backoff with jitter and backs off longer when rate-limited', () => {
    const normal0 = computeReconnectDelayMs(0, false, () => 0.5);
    const normal2 = computeReconnectDelayMs(2, false, () => 0.5);
    const rateLimited0 = computeReconnectDelayMs(0, true, () => 0.5);

    expect(normal0).toBe(1_000);
    expect(normal2).toBe(4_000);
    expect(rateLimited0).toBe(5_000);

    // Jitter varies within [0.7x, 1.3x]
    expect(computeReconnectDelayMs(0, false, () => 0)).toBe(700);
    expect(computeReconnectDelayMs(0, false, () => 1)).toBe(1_300);
  });
});
