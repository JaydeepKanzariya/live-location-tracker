import type { ClientLocationUpdate, SessionSettings } from '@llt/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelfLocalFix } from '../store/usePresenceStore.js';
import { LocationSendScheduler } from './location-scheduler.js';
import { FRESH_FIX_TIMEOUT_MS, VisibilityResumeController } from './visibility-resume.js';
import { MainThreadTimerBackend } from './worker-timer.js';

const SETTINGS: SessionSettings = {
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
    headingDeg: 90,
    speedMps: 1.5,
    occurredAt,
    source: 'gps',
  };
}

describe('[F3][#20] VisibilityResumeController', () => {
  let sent: ClientLocationUpdate[];
  let seq: number;
  let sharing: boolean;
  let simulatorActive: boolean;
  let socketConnected: boolean;
  let watchRestarts: number;
  let recoveredGaps: number[];
  let freshFixHandler:
    | ((onSuccess: (fix: SelfLocalFix) => void, onError: () => void, timeoutMs: number) => void)
    | null;
  let scheduler: LocationSendScheduler;
  let controller: VisibilityResumeController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T10:00:00.000Z'));
    sent = [];
    seq = 0;
    sharing = true;
    simulatorActive = false;
    socketConnected = true;
    watchRestarts = 0;
    recoveredGaps = [];
    freshFixHandler = null;

    scheduler = new LocationSendScheduler({
      getSettings: () => SETTINGS,
      sendUpdate: (payload) => sent.push(payload),
      onAckReaction: (reaction, eventId) => {
        if (eventId) controller.onAck(eventId, reaction);
      },
      now: () => Date.now(),
      uuid: () => {
        seq += 1;
        return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      },
      timerBackend: new MainThreadTimerBackend(),
    });

    controller = new VisibilityResumeController({
      isSharing: () => sharing,
      isSimulatorActive: () => simulatorActive,
      isSocketConnected: () => socketConnected,
      isHeartbeatOverdue: (nowMs) => scheduler.isHeartbeatOverdue(nowMs),
      getLastAckedAt: () => scheduler.getLastAckedAt(),
      getStaleFadeMs: () => SETTINGS.staleFadeMs,
      requestFreshPosition: (onSuccess, onError, timeoutMs) => {
        freshFixHandler?.(onSuccess, onError, timeoutMs);
      },
      restartWatch: () => {
        watchRestarts += 1;
      },
      applyAndSendFreshFix: (fix, forceIfOverdue) =>
        scheduler.sendPositionOnReturn(fix, forceIfOverdue),
      sendFallbackHeartbeat: () => scheduler.sendHeartbeatIfOverdue(),
      onBackgroundGapRecovered: (gapMs) => recoveredGaps.push(gapMs),
      now: () => Date.now(),
    });
  });

  afterEach(() => {
    controller.reset();
    scheduler.dispose();
    vi.useRealTimers();
  });

  it('[F3][#20] on return with a fresh fix available, sends exactly one normal update and no heartbeat', () => {
    scheduler.start();
    const t0 = Date.now();
    const firstId = scheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    scheduler.handleAck({ ok: true, partition: 0, offset: '1' }, firstId!);
    expect(sent).toHaveLength(1);

    // Simulate mobile page suspension: clock jumps 32 s without timers firing
    vi.setSystemTime(t0 + 32_000);

    const freshFixTime = t0 + 32_200;
    freshFixHandler = (onSuccess) => {
      setTimeout(() => onSuccess(makeFix(23.023, 72.5719, freshFixTime)), 200);
    };

    controller.onVisible();
    expect(watchRestarts).toBe(1);

    // Fresh fix arrives at +200 ms -> sent as normal update (occurredAt === fix.occurredAt)
    vi.advanceTimersByTime(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.lat).toBe(23.023);
    expect(sent[1]?.occurredAt).toBe(freshFixTime);

    // Waiting past the 5 s fallback timeout must NOT send a second heartbeat
    vi.advanceTimersByTime(FRESH_FIX_TIMEOUT_MS + 1_000);
    expect(sent).toHaveLength(2);
  });

  it('[F3][#20] on return with no fresh fix in time and a heartbeat overdue, sends exactly one heartbeat with a new eventId', () => {
    scheduler.start();
    const t0 = Date.now();
    const firstId = scheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    scheduler.handleAck({ ok: true, partition: 0, offset: '1' }, firstId!);
    expect(sent).toHaveLength(1);

    // Simulate suspended page for 28 s (overdue past 15 s heartbeat and 25 s fade)
    vi.setSystemTime(t0 + 28_000);

    // getCurrentPosition never resolves in time
    freshFixHandler = () => undefined;

    controller.onVisible();
    expect(sent).toHaveLength(1);

    // Right before 5 s timeout, still waiting for fresh fix
    vi.advanceTimersByTime(FRESH_FIX_TIMEOUT_MS - 1);
    expect(sent).toHaveLength(1);

    // At 5 s timeout, exactly one heartbeat is sent with a NEW eventId and fresh occurredAt = now
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.eventId).not.toBe(sent[0]?.eventId);
    expect(sent[1]?.lat).toBe(23.0225);
    expect(sent[1]?.lng).toBe(72.5714);
    expect(sent[1]?.occurredAt).toBe(t0 + 28_000 + FRESH_FIX_TIMEOUT_MS);
  });

  it('[F3][#20] on return when nothing is overdue, sends nothing extra', () => {
    scheduler.start();
    const t0 = Date.now();
    const firstId = scheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    scheduler.handleAck({ ok: true, partition: 0, offset: '1' }, firstId!);
    expect(sent).toHaveLength(1);

    // Only 5 s elapsed (< 15 s heartbeatMs), stationary position
    vi.setSystemTime(t0 + 5_000);
    freshFixHandler = (onSuccess) => {
      onSuccess(makeFix(23.0225, 72.5714, t0 + 5_000));
    };

    controller.onVisible();
    vi.advanceTimersByTime(FRESH_FIX_TIMEOUT_MS + 1_000);
    expect(sent).toHaveLength(1);
    expect(recoveredGaps).toEqual([]);
  });

  it('[F3][#20] shows recovery notice ONLY when acknowledged-send gap exceeded 25 s and catch-up ack is ok', () => {
    scheduler.start();
    const t0 = Date.now();
    const firstId = scheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    scheduler.handleAck({ ok: true, partition: 0, offset: '1' }, firstId!);

    // Case 1: gap is 20 s (overdue > 15 s, so catch-up sends, but <= 25 s staleFadeMs -> NO notice)
    vi.setSystemTime(t0 + 20_000);
    freshFixHandler = (_ok, onErr) => onErr();
    controller.onVisible();
    expect(sent).toHaveLength(2);
    scheduler.handleAck({ ok: true, partition: 0, offset: '2' }, sent[1]!.eventId);
    expect(recoveredGaps).toEqual([]);

    // Case 2: gap is 30 s (> 25 s), catch-up ack is INVALID_PAYLOAD (plausibility rejection) -> NO notice
    vi.setSystemTime(t0 + 50_000);
    freshFixHandler = (onSuccess) => onSuccess(makeFix(24.0, 73.0, t0 + 50_000));
    controller.onVisible();
    expect(sent).toHaveLength(3);
    scheduler.handleAck({ ok: false, code: 'INVALID_PAYLOAD' }, sent[2]!.eventId);
    expect(recoveredGaps).toEqual([]);

    // Case 3: gap from last accepted ack (t0 + 20 s) is 35 s (> 25 s), catch-up ack is ok -> notice fires!
    vi.setSystemTime(t0 + 55_000);
    freshFixHandler = (onSuccess) => onSuccess(makeFix(23.0226, 72.5715, t0 + 55_000));
    controller.onVisible();
    expect(sent).toHaveLength(4);
    scheduler.handleAck({ ok: true, partition: 0, offset: '3' }, sent[3]!.eventId);
    expect(recoveredGaps).toHaveLength(1);
    expect(recoveredGaps[0]).toBe(35_000);
  });

  it('[F3][#20] waits for socket reconnect first before sending catch-up, and sends at most once', () => {
    scheduler.start();
    const t0 = Date.now();
    const firstId = scheduler.onPosition(makeFix(23.0225, 72.5714, t0));
    scheduler.handleAck({ ok: true, partition: 0, offset: '1' }, firstId!);

    // Socket dropped while hidden for 40 s
    socketConnected = false;
    vi.setSystemTime(t0 + 40_000);
    freshFixHandler = (onSuccess) => onSuccess(makeFix(23.0228, 72.5716, t0 + 40_500));

    // User returns while socket is still offline -> must NOT send yet
    controller.onVisible();
    expect(sent).toHaveLength(1);

    // Socket reconnects 500 ms later -> triggers single catch-up fresh fix
    vi.setSystemTime(t0 + 40_500);
    socketConnected = true;
    controller.onSocketConnected();
    expect(sent).toHaveLength(2);

    // Ack triggers notice because ack gap (40.5 s) > 25 s
    scheduler.handleAck({ ok: true, partition: 0, offset: '2' }, sent[1]!.eventId);
    expect(recoveredGaps).toEqual([40_500]);
  });
});
