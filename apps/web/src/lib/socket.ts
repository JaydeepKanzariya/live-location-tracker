import {
  LocationUpdateAckSchema,
  PresenceEntrySchema,
  SessionReadyPayloadSchema,
  UserOfflinePayloadSchema,
  type ClientLocationUpdate,
  type ClientToServerEvents,
  type LocationUpdateAck,
  type PresenceEntry,
  type ServerToClientEvents,
  type SessionReadyPayload,
  type UserOfflinePayload,
} from '@llt/contracts';
import { io, type Socket } from 'socket.io-client';
import { z } from 'zod';

const PresenceEntriesArraySchema = z.array(PresenceEntrySchema);

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface SocketClientCallbacks {
  onConnecting: () => void;
  onConnected: () => void;
  onReconnecting: () => void;
  onDisconnected: (reason: string) => void;
  onSessionReady: (payload: SessionReadyPayload) => void;
  onPresenceSnapshot: (entries: PresenceEntry[]) => void;
  onLocationBatch: (entries: PresenceEntry[]) => void;
  onUserOffline: (payload: UserOfflinePayload) => void;
  onAuthExpired: () => void;
  onServerDraining: () => void;
  onConnectError: (code: 'unauthorized' | 'rate_limited' | 'other', retryDelayMs: number) => void;
}

/**
 * Computes exponential backoff with +/- 30% jitter so reconnecting clients never
 * stampede the gateway's 60/min Socket.IO handshake rate limit.
 */
export function computeReconnectDelayMs(
  attempt: number,
  rateLimited: boolean,
  random: () => number = Math.random,
): number {
  const base = rateLimited ? 5_000 : 1_000;
  const max = rateLimited ? 30_000 : 20_000;
  const exp = Math.min(max, base * Math.pow(2, Math.min(attempt, 5)));
  const jitter = 0.7 + random() * 0.6; // [0.7, 1.3)
  return Math.round(exp * jitter);
}

/**
 * Managed Socket.IO connection wrapper:
 * - Same-origin with `withCredentials: true` (never initialized while signed out).
 * - Validates every server-to-client event with `@llt/contracts` Zod schemas.
 * - Handles jittered reconnect backoff, `auth:expired` (stops reconnecting), and
 *   `server:draining` (quiet reconnect with jitter).
 */
export class SignalSocketClient {
  private socket: AppSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private draining = false;

  constructor(private readonly callbacks: SocketClientCallbacks) {}

  connect(): void {
    this.stopped = false;
    this.draining = false;
    this.clearReconnectTimer();

    if (this.socket) {
      if (!this.socket.connected) {
        this.callbacks.onConnecting();
        this.socket.connect();
      }
      return;
    }

    this.callbacks.onConnecting();

    // Disable Socket.IO's built-in infinite reconnect loop so we have exact control over
    // `unauthorized` (stop immediately), `rate_limited` (longer backoff), and `server:draining`.
    const socket: AppSocket = io({
      autoConnect: false,
      withCredentials: true,
      transports: ['websocket', 'polling'],
      reconnection: false,
    });

    socket.on('connect', () => {
      this.reconnectAttempt = 0;
      this.draining = false;
      this.callbacks.onConnected();
    });

    socket.on('disconnect', (reason) => {
      if (this.stopped) {
        this.callbacks.onDisconnected(reason);
        return;
      }
      // If the client intentionally closed or auth expired, do not reconnect.
      if (reason === 'io client disconnect') {
        this.callbacks.onDisconnected(reason);
        return;
      }
      if (this.draining) {
        this.scheduleReconnect(false, 500 + Math.round(Math.random() * 1_500));
      } else {
        this.callbacks.onReconnecting();
        this.scheduleReconnect(false);
      }
    });

    socket.on('connect_error', (err) => {
      if (this.stopped) return;
      const msg = err.message ?? '';
      if (msg === 'unauthorized') {
        this.stopped = true;
        this.clearReconnectTimer();
        this.callbacks.onConnectError('unauthorized', 0);
        this.callbacks.onAuthExpired();
        return;
      }
      const rateLimited = msg === 'rate_limited';
      const delayMs = computeReconnectDelayMs(this.reconnectAttempt, rateLimited);
      this.callbacks.onConnectError(rateLimited ? 'rate_limited' : 'other', delayMs);
      this.callbacks.onReconnecting();
      this.scheduleReconnect(rateLimited, delayMs);
    });

    socket.on('session:ready', (raw: unknown) => {
      const parsed = SessionReadyPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      this.callbacks.onSessionReady(parsed.data);
    });

    socket.on('presence:snapshot', (raw: unknown) => {
      const parsed = PresenceEntriesArraySchema.safeParse(raw);
      if (!parsed.success) return;
      this.callbacks.onPresenceSnapshot(parsed.data);
    });

    socket.on('location:batch', (raw: unknown) => {
      const parsed = PresenceEntriesArraySchema.safeParse(raw);
      if (!parsed.success) return;
      this.callbacks.onLocationBatch(parsed.data);
    });

    socket.on('user:offline', (raw: unknown) => {
      const parsed = UserOfflinePayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      this.callbacks.onUserOffline(parsed.data);
    });

    socket.on('auth:expired', () => {
      this.stopped = true;
      this.clearReconnectTimer();
      socket.disconnect();
      this.callbacks.onAuthExpired();
    });

    socket.on('server:draining', () => {
      // Quietly reconnect to land on a healthy pod once the gateway disconnects us.
      this.draining = true;
      this.callbacks.onServerDraining();
    });

    this.socket = socket;
    socket.connect();
  }

  disconnect(): void {
    this.stopped = true;
    this.draining = false;
    this.clearReconnectTimer();
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }

  get connected(): boolean {
    return Boolean(this.socket?.connected);
  }

  emitLocationUpdate(
    payload: ClientLocationUpdate,
    onAck?: (ack: LocationUpdateAck) => void,
  ): boolean {
    if (!this.socket?.connected) return false;
    this.socket.emit('location:update', payload, (rawAck: unknown) => {
      const parsed = LocationUpdateAckSchema.safeParse(rawAck);
      if (parsed.success) {
        onAck?.(parsed.data);
      }
    });
    return true;
  }

  emitSharingStop(): void {
    if (!this.socket?.connected) return;
    this.socket.emit('sharing:stop', {});
  }

  private scheduleReconnect(rateLimited: boolean, explicitDelayMs?: number): void {
    if (this.stopped) return;
    this.clearReconnectTimer();
    const delayMs =
      explicitDelayMs ?? computeReconnectDelayMs(this.reconnectAttempt, rateLimited);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || !this.socket) return;
      this.socket.connect();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
