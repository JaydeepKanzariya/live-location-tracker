import {
  haversineMeters,
  type ClientLocationUpdate,
  type LocationUpdateAck,
  type SessionSettings,
} from '@llt/contracts';
import type { SelfLocalFix } from '../store/usePresenceStore.js';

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
  onAckReaction?: (reaction: AckReaction) => void;
  now?: () => number;
  uuid?: () => string;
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
  private active = false;
  private lastFix: SelfLocalFix | null = null;
  private lastSentFix: SelfLocalFix | null = null;
  private lastSentAt: number | null = null;
  private backoffUntil = 0;
  private trailingTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: LocationSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.uuid = deps.uuid ?? (() => crypto.randomUUID());
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.lastSentAt = null;
    this.lastSentFix = null;
    if (this.lastFix) {
      this.trySend(this.lastFix, true);
    }
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    this.lastFix = null;
    this.lastSentFix = null;
    this.lastSentAt = null;
    this.backoffUntil = 0;
  }

  /** Called when session:ready updates timings mid-session. */
  onSettingsUpdated(): void {
    if (!this.active || !this.lastFix) return;
    this.scheduleHeartbeat();
  }

  onPosition(fix: SelfLocalFix): void {
    this.lastFix = fix;
    if (!this.active) return;

    // First fix after starting: send right away (respecting backoff if any).
    if (this.lastSentAt === null || this.lastSentFix === null) {
      this.trySend(fix, false);
      return;
    }

    const movedM = haversineMeters(
      { lat: this.lastSentFix.lat, lng: this.lastSentFix.lng },
      { lat: fix.lat, lng: fix.lng },
    );

    if (movedM < MIN_MOVEMENT_METERS) {
      // Stationary: let the heartbeat timer keep presence alive.
      return;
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
      this.trySend(fix, false);
    } else if (!this.trailingTimer) {
      this.trailingTimer = setTimeout(() => {
        this.trailingTimer = null;
        if (this.active && this.lastFix) {
          this.trySend(this.lastFix, false);
        }
      }, delayMs);
    }
  }

  handleAck(ack: LocationUpdateAck): AckReaction {
    const reaction = interpretLocationAck(ack);
    const nowMs = this.now();
    const settings = this.deps.getSettings();

    if (reaction.kind === 'rate_limited') {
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

    this.deps.onAckReaction?.(reaction);
    return reaction;
  }

  /** Re-sends the last known position immediately (e.g. after socket reconnect). */
  flushNow(): void {
    if (!this.active || !this.lastFix) return;
    this.trySend(this.lastFix, true);
  }

  private trySend(fix: SelfLocalFix, isHeartbeat: boolean): void {
    if (!this.active) return;
    const nowMs = this.now();
    const settings = this.deps.getSettings();

    const minAllowedAt = Math.max(
      this.lastSentAt !== null ? this.lastSentAt + settings.minIntervalMs : 0,
      this.backoffUntil,
    );

    if (nowMs < minAllowedAt) {
      const waitMs = minAllowedAt - nowMs;
      this.clearTrailingTimer();
      this.trailingTimer = setTimeout(() => {
        this.trailingTimer = null;
        if (this.active && this.lastFix) {
          this.trySend(this.lastFix, isHeartbeat);
        }
      }, waitMs);
      return;
    }

    const payload: ClientLocationUpdate = {
      eventId: this.uuid(),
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
  }

  private scheduleHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (!this.active || !this.lastFix) return;
    const settings = this.deps.getSettings();
    const delayMs = Math.max(settings.heartbeatMs, settings.minIntervalMs);
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (this.active && this.lastFix) {
        this.trySend(this.lastFix, true);
      }
    }, delayMs);
  }

  private rescheduleTimersAfterBackoff(): void {
    if (!this.active) return;
    if (this.trailingTimer && this.lastFix) {
      this.clearTrailingTimer();
      const waitMs = Math.max(0, this.backoffUntil - this.now());
      this.trailingTimer = setTimeout(() => {
        this.trailingTimer = null;
        if (this.active && this.lastFix) {
          this.trySend(this.lastFix, false);
        }
      }, waitMs);
    }
  }

  private clearTrailingTimer(): void {
    if (this.trailingTimer) {
      clearTimeout(this.trailingTimer);
      this.trailingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearTrailingTimer();
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
