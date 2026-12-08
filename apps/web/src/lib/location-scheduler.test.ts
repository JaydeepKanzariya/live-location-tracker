import type { ClientLocationUpdate, SessionSettings } from '@llt/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  interpretLocationAck,
  LocationSendScheduler,
  type AckReaction,
} from './location-scheduler.js';
import type { WorkerInMessage, WorkerOutMessage } from './heartbeat.worker.js';
import { createHeartbeatTimerBackend, type WorkerLike } from './worker-timer.js';
import type { SelfLocalFix } from '../store/usePresenceStore.js';

class StubWorker implements WorkerLike {
  readonly posted: WorkerInMessage[] = [];
  terminated = false;
  private readonly messageListeners: Array<(event: MessageEvent<WorkerOutMessage>) => void> = [];
  private readonly errorListeners: Array<(event: Event) => void> = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  postMessage(message: WorkerInMessage): void {
    this.posted.push(message);
    if (message.type === 'cancel') {
      if (message.kind === 'all') {
        for (const h of this.timers.values()) clearTimeout(h);
        this.timers.clear();
      } else {
        const h = this.timers.get(message.kind);
        if (h) clearTimeout(h);
        this.timers.delete(message.kind);
      }
      return;
    }
    const existing = this.timers.get(message.kind);
    if (existing) clearTimeout(existing);
    const handle = setTimeout(() => {
      this.timers.delete(message.kind);
      if (this.terminated) return;
      const evt = {
        data: { type: 'tick', kind: message.kind, token: message.token },
      } as MessageEvent<WorkerOutMessage>;
      for (const listener of this.messageListeners) {
        listener(evt);
      }
    }, message.delayMs);
    this.timers.set(message.kind, handle);
  }

  terminate(): void {
    this.terminated = true;
    for (const h of this.timers.values()) clearTimeout(h);
    this.timers.clear();
  }

  addEventListener(
    type: 'message' | 'error',
    listener: ((event: MessageEvent<WorkerOutMessage>) => void) | ((event: Event) => void),
  ): void {
    if (type === 'message') {
      this.messageListeners.push(listener as (event: MessageEvent<WorkerOutMessage>) => void);
    } else {
      this.errorListeners.push(listener as (event: Event) => void);
    }
  }

  triggerError(): void {
    const evt = new Event('error');
    for (const listener of this.errorListeners) {
      listener(evt);
    }
  }
}

const DEFAULT_SETTINGS: SessionSettings = {
  sendIntervalMs: 3_000,
  minIntervalMs: 1_000,
  heartbeatMs: 15_000,
  staleFadeMs: 25_000,
  staleAfterMs: 30_000,
  clientRemoveMs: 35_000,
};

function makeFix(lat: number, lng: number, occurredAt: number): SelfLocalFix {
  return {
    lat,
    lng,
    accuracyM: 6,
    headingDeg: 45,
    speedMps: 3.2,
    occurredAt,
    source: 'gps',
  };
}

describe('LocationSendScheduler', () => {
  let sent: ClientLocationUpdate[];
  let reactions: AckReaction[];
  let seq: number;
  let scheduler: LocationSendScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
    sent = [];
    reactions = [];
    seq = 0;
    scheduler = new LocationSendScheduler({
      getSettings: () => DEFAULT_SETTINGS,
      sendUpdate: (payload) => sent.push(payload),
      onAckReaction: (reaction) => reactions.push(reaction),
      now: () => Date.now(),
      uuid: () => {
        seq += 1;
        return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      },
    });
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
  });

  it('sends the first fix immediately and re-sends stationary heartbeat at heartbeatMs with a NEW eventId and fresh occurredAt', () => {
    scheduler.start();
    const t0 = Date.now();
    scheduler.onPosition(makeFix(23.0225, 72.5714, t0));

    expect(sent).toHaveLength(1);
    expect(sent[0]?.eventId).toBe('00000000-0000-4000-8000-000000000001');
    expect(sent[0]?.occurredAt).toBe(t0);

    // No new watchPosition fires (stationary / Playwright mocked geolocation)
    vi.advanceTimersByTime(14_999);
    expect(sent).toHaveLength(1);

    // At 15_000 ms, heartbeat fires with a NEW eventId and occurredAt = now
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.eventId).toBe('00000000-0000-4000-8000-000000000002');
    expect(sent[1]?.occurredAt).toBe(t0 + 15_000);
    expect(sent[1]?.lat).toBe(23.0225);
    expect(sent[1]?.lng).toBe(72.5714);

    // Another 15 s -> another heartbeat with yet another eventId
    vi.advanceTimersByTime(15_000);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.eventId).toBe('00000000-0000-4000-8000-000000000003');
    expect(sent[2]?.occurredAt).toBe(t0 + 30_000);
  });

  it('throttles movement updates to sendIntervalMs, ignores tiny jitter < 3 m, and never sends faster than minIntervalMs', () => {
    scheduler.start();
    scheduler.onPosition(makeFix(23.0225, 72.5714, Date.now()));
    expect(sent).toHaveLength(1);

    // Tiny jitter (~0.5 m) after 3 s -> ignored until heartbeat
    vi.advanceTimersByTime(3_500);
    scheduler.onPosition(makeFix(23.022504, 72.5714, Date.now()));
    expect(sent).toHaveLength(1);

    // Real move (~20 m) after 3.5 s -> sent immediately
    scheduler.onPosition(makeFix(23.0227, 72.5714, Date.now()));
    expect(sent).toHaveLength(2);

    // Another move 500 ms later -> queued as trailing send, NOT sent early
    vi.advanceTimersByTime(500);
    scheduler.onPosition(makeFix(23.0229, 72.5714, Date.now()));
    expect(sent).toHaveLength(2);

    // At +2499 ms (2999 ms total since send #2) -> still not sent
    vi.advanceTimersByTime(2_499);
    expect(sent).toHaveLength(2);

    // At +1 ms (3000 ms since send #2) -> trailing send fires
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.lat).toBe(23.0229);
  });

  it('handles every server ack code and respects retryAfterMs backoff', () => {
    expect(interpretLocationAck({ ok: true, partition: 1, offset: '99' })).toEqual({
      kind: 'accepted',
      partition: 1,
      offset: '99',
    });
    expect(interpretLocationAck({ ok: true, duplicate: true })).toEqual({ kind: 'duplicate' });
    expect(interpretLocationAck({ ok: false, code: 'INVALID_PAYLOAD' }).kind).toBe(
      'invalid_payload',
    );
    expect(
      interpretLocationAck({ ok: false, code: 'UNAVAILABLE', retryAfterMs: 4_000 }),
    ).toMatchObject({
      kind: 'unavailable',
      retryAfterMs: 4_000,
    });

    scheduler.start();
    scheduler.onPosition(makeFix(23.0225, 72.5714, Date.now()));
    expect(sent).toHaveLength(1);

    // Server returns RATE_LIMITED with retryAfterMs = 6000
    const rl = scheduler.handleAck({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 6_000 });
    expect(rl.kind).toBe('rate_limited');

    // User moves 3 s later (normal sendIntervalMs elapsed, but backoff still has 3 s left!)
    vi.advanceTimersByTime(3_000);
    scheduler.onPosition(makeFix(23.0228, 72.5714, Date.now()));
    expect(sent).toHaveLength(1); // must respect retryAfterMs

    vi.advanceTimersByTime(2_999);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);

    // SESSION_EXPIRED stops the scheduler completely so no further heartbeats fire
    const expired = scheduler.handleAck({ ok: false, code: 'SESSION_EXPIRED' });
    expect(expired.kind).toBe('session_expired');
    vi.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(2);
    expect(reactions.map((r) => r.kind)).toEqual(['rate_limited', 'session_expired']);
  });

  it('[F3][#20] drives heartbeat and trailing sends via Web Worker and terminates worker on stop/dispose', () => {
    const createdWorkers: StubWorker[] = [];
    const workerScheduler = new LocationSendScheduler({
      getSettings: () => DEFAULT_SETTINGS,
      sendUpdate: (payload) => sent.push(payload),
      now: () => Date.now(),
      uuid: () => {
        seq += 1;
        return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      },
      timerBackend: createHeartbeatTimerBackend({
        createWorker: () => {
          const w = new StubWorker();
          createdWorkers.push(w);
          return w;
        },
      }),
    });

    // Lazy creation: no worker exists before sharing starts
    expect(createdWorkers).toHaveLength(0);
    expect(workerScheduler.isWorkerActive).toBe(false);

    workerScheduler.start();
    const t0 = Date.now();
    workerScheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    expect(sent).toHaveLength(1);
    expect(createdWorkers).toHaveLength(1);
    expect(workerScheduler.isWorkerActive).toBe(true);
    expect(
      createdWorkers[0]?.posted.some((m) => m.type === 'schedule' && m.kind === 'heartbeat'),
    ).toBe(true);

    // Worker fires heartbeat at 15 s with a brand-new eventId and occurredAt = now
    vi.advanceTimersByTime(15_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.eventId).not.toBe(sent[0]?.eventId);
    expect(sent[1]?.occurredAt).toBe(t0 + 15_000);

    // Stop sharing terminates the worker immediately
    workerScheduler.stop();
    expect(createdWorkers[0]?.terminated).toBe(true);
    expect(workerScheduler.isWorkerActive).toBe(false);

    // No further ticks fire after stop
    vi.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(2);
  });

  it('[F3][#20] falls back cleanly to main-thread timers when Worker is unavailable or throws (CSP)', () => {
    const fallbackScheduler = new LocationSendScheduler({
      getSettings: () => DEFAULT_SETTINGS,
      sendUpdate: (payload) => sent.push(payload),
      now: () => Date.now(),
      uuid: () => {
        seq += 1;
        return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      },
      timerBackend: createHeartbeatTimerBackend({
        createWorker: () => {
          throw new Error('Blocked by worker-src CSP');
        },
      }),
    });

    fallbackScheduler.start();
    const t0 = Date.now();
    fallbackScheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    expect(sent).toHaveLength(1);
    expect(fallbackScheduler.isWorkerActive).toBe(false);

    // Main-thread fallback timer still fires the 15 s stationary heartbeat
    vi.advanceTimersByTime(15_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.occurredAt).toBe(t0 + 15_000);

    fallbackScheduler.dispose();
  });

  it('[F3][#20] fails over to main-thread timers if the worker emits a runtime error mid-session', () => {
    const workers: StubWorker[] = [];
    const runtimeFallbackScheduler = new LocationSendScheduler({
      getSettings: () => DEFAULT_SETTINGS,
      sendUpdate: (payload) => sent.push(payload),
      now: () => Date.now(),
      uuid: () => {
        seq += 1;
        return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      },
      timerBackend: createHeartbeatTimerBackend({
        createWorker: () => {
          const w = new StubWorker();
          workers.push(w);
          return w;
        },
      }),
    });

    runtimeFallbackScheduler.start();
    runtimeFallbackScheduler.onPosition(makeFix(23.0225, 72.5714, Date.now()));
    expect(sent).toHaveLength(1);

    // After 5 s, worker crashes with error event -> remaining 10 s must transfer to main thread
    vi.advanceTimersByTime(5_000);
    workers[0]?.triggerError();
    expect(workers[0]?.terminated).toBe(true);
    expect(runtimeFallbackScheduler.isWorkerActive).toBe(false);

    vi.advanceTimersByTime(9_999);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);

    runtimeFallbackScheduler.dispose();
  });
});
