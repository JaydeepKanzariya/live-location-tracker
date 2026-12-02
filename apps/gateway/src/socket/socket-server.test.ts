import { describe, expect, it } from 'vitest';
import { clientIpFromHandshake } from './socket-server.js';

function makeSocket(address: string, xff?: string) {
  return {
    handshake: {
      address,
      headers: xff !== undefined ? { 'x-forwarded-for': xff } : {},
    },
  } as Parameters<typeof clientIpFromHandshake>[0];
}

describe('clientIpFromHandshake', () => {
  it('ignores X-Forwarded-For when trustProxy is false or 0', () => {
    expect(clientIpFromHandshake(makeSocket('127.0.0.1', '198.51.100.1'), false)).toBe('127.0.0.1');
    expect(clientIpFromHandshake(makeSocket('127.0.0.1', '198.51.100.1'), 0)).toBe('127.0.0.1');
  });

  it('walks right-to-left by hop count when trustProxy is a number', () => {
    const sock = makeSocket('127.0.0.1', '9.9.9.9, 198.51.100.77');
    expect(clientIpFromHandshake(sock, 1)).toBe('198.51.100.77');
    expect(clientIpFromHandshake(sock, 2)).toBe('9.9.9.9');
  });

  it('walks right-to-left for CIDR/IP lists so a client cannot spoof the leftmost X-Forwarded-For entry', () => {
    const sock = makeSocket('127.0.0.1', '9.9.9.9, 198.51.100.77');
    expect(clientIpFromHandshake(sock, ['127.0.0.1/8'])).toBe('198.51.100.77');

    // Multi-hop trusted proxy chain skips both trusted hops and stops at the real client IP
    const twoHop = makeSocket('127.0.0.1', '9.9.9.9, 198.51.100.77, 10.0.0.5');
    expect(clientIpFromHandshake(twoHop, ['127.0.0.1/8', '10.0.0.0/8'])).toBe('198.51.100.77');

    // Direct untrusted peer cannot spoof via X-Forwarded-For
    const direct = makeSocket('203.0.113.5', '198.51.100.77');
    expect(clientIpFromHandshake(direct, ['127.0.0.1/8'])).toBe('203.0.113.5');
  });
});
