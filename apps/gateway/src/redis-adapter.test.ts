import { createServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { Server } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { wrapAdapterPubClient } from './app.js';

describe('wrapAdapterPubClient [S1]', () => {
  it('catches Redis publish rejections during Socket.IO adapter broadcast without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const warn = vi.fn();
    const logger = { warn } as unknown as Logger;

    const rawPub = {
      publish: vi.fn().mockRejectedValue(new Error('Reached the max retries per request limit')),
      on: vi.fn(),
    } as unknown as Redis;

    const rawSub = {
      psubscribe: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockResolvedValue(undefined),
      punsubscribe: vi.fn().mockResolvedValue(undefined),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as Redis;

    const wrappedPub = wrapAdapterPubClient(rawPub, logger);
    const httpServer = createServer();
    const io = new Server(httpServer, {
      adapter: createAdapter(wrappedPub, rawSub),
    });

    try {
      // Simulate cross-pod `endSession` broadcast during a Redis blip.
      io.to('session:sid-blip-test').emit('auth:expired', { reason: 'logout' });
      // Allow microtasks / promise rejections to settle.
      await new Promise((r) => setTimeout(r, 30));

      expect(rawPub.publish).toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        { err: 'Reached the max retries per request limit' },
        'socket.io redis adapter publish failed; continuing locally',
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await io.close();
    }
  });
});
