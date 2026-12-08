import type { AckReaction } from './location-scheduler.js';
import type { SelfLocalFix } from '../store/usePresenceStore.js';

export const FRESH_FIX_TIMEOUT_MS = 5_000;

export interface VisibilityResumeDeps {
  isSharing: () => boolean;
  isSimulatorActive: () => boolean;
  isSocketConnected: () => boolean;
  isHeartbeatOverdue: (nowMs?: number) => boolean;
  getLastAckedAt: () => number | null;
  getStaleFadeMs: () => number;
  requestFreshPosition: (
    onSuccess: (fix: SelfLocalFix) => void,
    onError: () => void,
    timeoutMs: number,
  ) => void;
  restartWatch: () => void;
  applyAndSendFreshFix: (fix: SelfLocalFix, forceIfOverdue: boolean) => string | null;
  sendFallbackHeartbeat: () => string | null;
  onBackgroundGapRecovered: (gapMs: number) => void;
  now?: () => number;
}

interface PendingCatchUpAck {
  eventId: string;
  prevAckedAt: number | null;
}

/**
 * Coordinates catch-up behaviour when a hidden or bfcache-restored tab returns to foreground
 * (Known limit #20):
 * 1. Waits for the Socket.IO connection first if it dropped while backgrounded.
 * 2. Restarts `watchPosition` (in case the browser dropped it) and requests a fresh GPS fix
 *    (`maximumAge: 0`, 5 s timeout).
 * 3. Sends at most ONE catch-up message per return: the fresh fix if it arrives in time,
 *    otherwise one normal heartbeat only if a heartbeat is overdue.
 * 4. Shows the honest "paused in background, now live again" notice ONLY after a catch-up
 *    message is acknowledged (`ok: true`) AND the gap since the previous acknowledged send
 *    exceeded `staleFadeMs` (25 s) — never on a rejected catch-up (`INVALID_PAYLOAD`) and
 *    never based solely on hidden duration.
 */
export class VisibilityResumeController {
  private readonly now: () => number;
  private awaitingReconnect = false;
  private activeAttemptId = 0;
  private activeAttemptSettled = true;
  private activeAttemptPrevAckedAt: number | null = null;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAck: PendingCatchUpAck | null = null;

  constructor(private readonly deps: VisibilityResumeDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Called on `visibilitychange` (when transitioning to `visible`) or `pageshow` (`persisted`).
   */
  onVisible(): void {
    if (!this.deps.isSharing()) return;

    if (!this.deps.isSimulatorActive()) {
      this.deps.restartWatch();
    }

    if (!this.deps.isSocketConnected()) {
      this.awaitingReconnect = true;
      return;
    }

    this.startCatchUp(false);
  }

  /**
   * Called when Socket.IO reconnects after a disconnect. Unifies reconnect recovery with
   * any deferred visibility return so at most one catch-up message is sent.
   */
  onSocketConnected(): void {
    if (!this.deps.isSharing()) {
      this.awaitingReconnect = false;
      return;
    }
    const wasWaiting = this.awaitingReconnect;
    this.awaitingReconnect = false;
    this.startCatchUp(wasWaiting || true);
  }

  /**
   * Notifies the controller if `watchPosition` delivered a fresh fix while a return catch-up
   * attempt was already waiting on `getCurrentPosition`, preventing a second send.
   */
  onWatchPositionSent(eventId: string): void {
    if (this.activeAttemptSettled) return;
    this.activeAttemptSettled = true;
    this.clearFallbackTimer();
    this.pendingAck = {
      eventId,
      prevAckedAt: this.activeAttemptPrevAckedAt,
    };
  }

  /**
   * Evaluates a server `location:update` ack. Only an `accepted` or `duplicate` ack whose
   * gap from the prior acknowledged send exceeded `staleFadeMs` (25 s) triggers the notice.
   */
  onAck(eventId: string, reaction: AckReaction): void {
    if (!this.pendingAck || this.pendingAck.eventId !== eventId) return;
    const { prevAckedAt } = this.pendingAck;
    this.pendingAck = null;

    if (reaction.kind !== 'accepted' && reaction.kind !== 'duplicate') {
      // Rejected catch-up (e.g. INVALID_PAYLOAD from 300 m/s plausibility check):
      // never report "live again".
      return;
    }

    if (prevAckedAt !== null) {
      const gapMs = this.now() - prevAckedAt;
      if (gapMs > this.deps.getStaleFadeMs()) {
        this.deps.onBackgroundGapRecovered(gapMs);
      }
    }
  }

  reset(): void {
    this.awaitingReconnect = false;
    this.activeAttemptId += 1;
    this.activeAttemptSettled = true;
    this.activeAttemptPrevAckedAt = null;
    this.pendingAck = null;
    this.clearFallbackTimer();
  }

  private startCatchUp(socketJustReconnected: boolean): void {
    this.clearFallbackTimer();
    const nowMs = this.now();
    const overdue = this.deps.isHeartbeatOverdue(nowMs);
    const prevAckedAt = this.deps.getLastAckedAt();

    // Simulator mode has no hardware GPS to query: send one heartbeat only if overdue or reconnected.
    if (this.deps.isSimulatorActive()) {
      if (overdue || socketJustReconnected) {
        const eventId = this.deps.sendFallbackHeartbeat();
        if (eventId) {
          this.pendingAck = { eventId, prevAckedAt };
        }
      }
      return;
    }

    const attemptId = ++this.activeAttemptId;
    this.activeAttemptSettled = false;
    this.activeAttemptPrevAckedAt = prevAckedAt;

    const finishWithHeartbeatFallback = () => {
      if (attemptId !== this.activeAttemptId || this.activeAttemptSettled) return;
      this.activeAttemptSettled = true;
      this.clearFallbackTimer();

      if (!this.deps.isSharing() || !this.deps.isSocketConnected()) return;
      if (!this.deps.isHeartbeatOverdue(this.now()) && !socketJustReconnected) return;

      const eventId = this.deps.sendFallbackHeartbeat();
      if (eventId) {
        this.pendingAck = { eventId, prevAckedAt };
      }
    };

    this.fallbackTimer = setTimeout(finishWithHeartbeatFallback, FRESH_FIX_TIMEOUT_MS);

    this.deps.requestFreshPosition(
      (fix) => {
        if (attemptId !== this.activeAttemptId || this.activeAttemptSettled) return;
        this.activeAttemptSettled = true;
        this.clearFallbackTimer();

        if (!this.deps.isSharing() || !this.deps.isSocketConnected()) return;

        // If a heartbeat is overdue or the socket reconnected, send this fresh fix even if
        // coordinates are unchanged. Otherwise only send if moved >= 3 m (no extra send).
        const forceSend = this.deps.isHeartbeatOverdue(this.now()) || socketJustReconnected;
        const eventId = this.deps.applyAndSendFreshFix(fix, forceSend);
        if (eventId) {
          this.pendingAck = { eventId, prevAckedAt };
        }
      },
      () => {
        finishWithHeartbeatFallback();
      },
      FRESH_FIX_TIMEOUT_MS,
    );
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }
}
