import {
  haversineMeters,
  type ClientLocationUpdate,
  type LocationUpdateAck,
  type SessionSettings,
} from '@llt/contracts';
import type { SelfLocalFix } from '../store/usePresenceStore.js';
import { createHeartbeatTimerBackend, type TimerBackend } from './worker-timer.js';

export const MIN_MOVEMENT_METERS = 3;

export interface AckReaction {
  kind:
    | 'accepted'
    | 'duplicate'
    | 'rate_limited'
    | 'invalid_payload'
    | 'session_expired'
    | 'unavailable';
  partition?: number;
  offset?: string;
  retryAfterMs?: number;
  message?: string;
}

export interface LocationSchedulerDeps {
  getSettings: () => SessionSettings;
  sendUpdate: (payload: ClientLocationUpdate) => void;
  onAckReaction?: (reaction: AckReaction, eventId?: string) => void;
  now?: () => number;
  uuid?: () => string;
  /** Optional timer backend override; defaults to the Web Worker timer with setTimeout fallback. */
  timerBackend?: TimerBackend;
}

/**
 * Interprets a server location:update ack into a typed UI/scheduler reaction.
 */
export function interpretLocationAck(ack: LocationUpdateAck): AckReaction {
  if (ack.ok) {
    if ('duplicate' in ack) {
      return { kind: 'duplicate' };
    }
    return { kind: 'accepted', partition: ack.partition, offset: ack.offset };
  }
  switch (ack.code) {
    case 'RATE_LIMITED':
      return {
        kind: 'rate_limited',
        retryAfterMs: ack.retryAfterMs,
        message: ack.retryAfterMs
          ? `Rate limited — pausing updates for ${(ack.retryAfterMs / 1000).toFixed(1)}s`
          : 'Rate limited — slowing down location updates',
      };
    case 'INVALID_PAYLOAD':
      return {
        kind: 'invalid_payload',
        message: 'Location update rejected (implausible jump or invalid coordinates)',
      };
    case 'SESSION_EXPIRED':
      return {
        kind: 'session_expired',
        message: 'Session expired — sign in again to continue sharing',
      };
    case 'UNAVAILABLE':
      return {
        kind: 'unavailable',
        retryAfterMs: ack.retryAfterMs,
        message: 'Live pipeline temporarily unavailable — retrying shortly',
      };
  }
}

/**
 * Governs client location transmission cadence:
 * - Never sends faster than `settings.minIntervalMs` (or an active `retryAfterMs` backoff).
 * - Sends the first fix right away, then throttles movement updates to `settings.sendIntervalMs`
 *   when moved >= 3 m (scheduling a trailing send if a move arrives early).
 * - Re-sends the last known fix every `settings.heartbeatMs` with a brand-new `eventId`
 *   and `occurredAt = now()` so stationary users (and mocked geolocation in Playwright)
 *   never go stale on the server.
 */
export class LocationSendScheduler {
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly timers: TimerBackend;
  private active = false;
  private lastFix: SelfLocalFix | null = null;
  private lastSentFix: SelfLocalFix | null = null;
  private lastSentAt: number | null = null;
  private lastAckedAt: number | null = null;
  private backoffUntil = 0;
  private hasTrailingPending = false;

  constructor(private readonly deps: LocationSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.uuid = deps.uuid ?? (() => crypto.randomUUID());
    this.timers = deps.timerBackend ?? createHeartbeatTimerBackend();
  }

  get isWorkerActive(): boolean {
    return this.timers.isWorkerActive;
  }

  getLastSentAt(): number | null {
    return this.lastSentAt;
  }

  getLastAckedAt(): number | null {
    return this.lastAckedAt;
  }

  isHeartbeatOverdue(nowMs: number = this.now()): boolean {
    if (!this.active || !this.lastFix) return false;
    if (this.lastSentAt === null) return true;
    const settings = this.deps.getSettings();
    return nowMs - this.lastSentAt >= Math.max(settings.heartbeatMs, settings.minIntervalMs);
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.lastSentAt = null;
    this.lastSentFix = null;
    this.lastAckedAt = null;
    if (this.lastFix) {
      this.trySend(this.lastFix, true);
    }
  }

  stop(): void {
    this.active = false;
    this.hasTrailingPending = false;
    this.timers.dispose();
    this.lastFix = null;
    this.lastSentFix = null;
    this.lastSentAt = null;
    this.lastAckedAt = null;
    this.backoffUntil = 0;
  }

  dispose(): void {
    this.stop();
  }

  /** Called when session:ready updates timings mid-session. */
  onSettingsUpdated(): void {
    if (!this.active || !this.lastFix) return;
    this.scheduleHeartbeat();
  }

  onPosition(fix: SelfLocalFix): string | null {
    this.lastFix = fix;
    if (!this.active) return null;

    // First fix after starting: send right away (respecting backoff if any).
    if (this.lastSentAt === null || this.lastSentFix === null) {
      return this.trySend(fix, false);
    }

    const movedM = haversineMeters(
      { lat: this.lastSentFix.lat, lng: this.lastSentFix.lng },
      { lat: fix.lat, lng: fix.lng },
    );

    if (movedM < MIN_MOVEMENT_METERS) {
      // Stationary: let the heartbeat timer keep presence alive.
      return null;
    }

    const settings = this.deps.getSettings();
    const earliest = Math.max(
      this.lastSentAt + settings.sendIntervalMs,
      this.lastSentAt + settings.minIntervalMs,
      this.backoffUntil,
    );
    const delayMs = earliest - this.now();

    if (delayMs <= 0) {
      this.clearTrailingTimer();
      return this.trySend(fix, false);
    } else if (!this.hasTrailingPending) {
      this.scheduleTrailing(delayMs, false);
    }
    return null;
  }

  /**
   * Sends a fresh GPS fix obtained on tab return.
   * When `forceIfOverdue` is true (heartbeat overdue or socket just reconnected), sends the
   * fresh fix as a normal update even if coordinates match the prior fix, resetting the
   * heartbeat timer so no duplicate heartbeat fires. Otherwise falls back to normal movement rules.
   */
  sendPositionOnReturn(fix: SelfLocalFix, forceIfOverdue: boolean): string | null {
    this.lastFix = fix;
    if (!this.active) return null;
    if (forceIfOverdue) {
      this.clearTrailingTimer();
      return this.trySend(fix, false);
    }
    return this.onPosition(fix);
  }

  /**
   * Sends one normal heartbeat (last fix, new eventId, occurredAt = now) only if a heartbeat
   * is overdue. Used as fallback when returning from a suspended tab without a fresh fix in time.
   */
  sendHeartbeatIfOverdue(): string | null {
    if (!this.isHeartbeatOverdue()) return null;
    if (!this.lastFix) return null;
    this.clearTrailingTimer();
    return this.trySend(this.lastFix, true);
  }

  handleAck(ack: LocationUpdateAck, eventId?: string): AckReaction {
    const reaction = interpretLocationAck(ack);
    const nowMs = this.now();
    const settings = this.deps.getSettings();

    if (reaction.kind === 'accepted' || reaction.kind === 'duplicate') {
      this.lastAckedAt = nowMs;
    } else if (reaction.kind === 'rate_limited') {
      const waitMs = reaction.retryAfterMs ?? settings.minIntervalMs;
      this.backoffUntil = Math.max(this.backoffUntil, nowMs + waitMs);
      this.rescheduleTimersAfterBackoff();
    } else if (reaction.kind === 'unavailable') {
      const waitMs = reaction.retryAfterMs ?? Math.max(settings.minIntervalMs, 2_000);
      this.backoffUntil = Math.max(this.backoffUntil, nowMs + waitMs);
      this.rescheduleTimersAfterBackoff();
    } else if (reaction.kind === 'session_expired') {
      this.stop();
    }

    this.deps.onAckReaction?.(reaction, eventId);
    return reaction;
  }

  /** Re-sends the last known position immediately (e.g. after socket reconnect). */
  flushNow(): string | null {
    if (!this.active || !this.lastFix) return null;
    return this.trySend(this.lastFix, true);
  }

  private trySend(fix: SelfLocalFix, isHeartbeat: boolean): string | null {
    if (!this.active) return null;
    const nowMs = this.now();
    const settings = this.deps.getSettings();

    const minAllowedAt = Math.max(
      this.lastSentAt !== null ? this.lastSentAt + settings.minIntervalMs : 0,
      this.backoffUntil,
    );

    if (nowMs < minAllowedAt) {
      const waitMs = minAllowedAt - nowMs;
      this.scheduleTrailing(waitMs, isHeartbeat);
      return null;
    }

    const eventId = this.uuid();
    const payload: ClientLocationUpdate = {
      eventId,
      lat: fix.lat,
      lng: fix.lng,
      accuracyM: fix.accuracyM,
      headingDeg: fix.headingDeg,
      speedMps: fix.speedMps,
      // Heartbeats MUST carry a fresh occurredAt = now so the server's max-age check accepts them.
      occurredAt: isHeartbeat ? nowMs : fix.occurredAt,
      source: fix.source,
    };

    this.lastSentAt = nowMs;
    this.lastSentFix = fix;
    this.deps.sendUpdate(payload);
    this.scheduleHeartbeat();
    return eventId;
  }

  private scheduleHeartbeat(): void {
    this.timers.cancel('heartbeat');
    if (!this.active || !this.lastFix) return;
    const settings = this.deps.getSettings();
    const delayMs = Math.max(settings.heartbeatMs, settings.minIntervalMs);
    this.timers.schedule('heartbeat', delayMs, () => {
      if (this.active && this.lastFix) {
        this.trySend(this.lastFix, true);
      }
    });
  }

  private scheduleTrailing(delayMs: number, isHeartbeat: boolean): void {
    this.hasTrailingPending = true;
    this.timers.schedule('trailing', delayMs, () => {
      this.hasTrailingPending = false;
      if (this.active && this.lastFix) {
        this.trySend(this.lastFix, isHeartbeat);
      }
    });
  }

  private rescheduleTimersAfterBackoff(): void {
    if (!this.active) return;
    if (this.hasTrailingPending && this.lastFix) {
      const waitMs = Math.max(0, this.backoffUntil - this.now());
      this.scheduleTrailing(waitMs, false);
    }
  }

  private clearTrailingTimer(): void {
    if (this.hasTrailingPending) {
      this.hasTrailingPending = false;
      this.timers.cancel('trailing');
    }
  }
}
