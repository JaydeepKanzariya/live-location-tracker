import type { ClientLocationUpdate, SessionSettings } from '@llt/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  interpretLocationAck,
  LocationSendScheduler,
  type AckReaction,
} from './location-scheduler.js';
import type { SelfLocalFix } from '../store/usePresenceStore.js';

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
});
