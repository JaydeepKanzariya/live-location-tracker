import {
  DEFAULT_TIMINGS,
  type PresenceEntry,
  type PresenceOfflineReason,
  type SessionSettings,
} from '@llt/contracts';
import { create } from 'zustand';

export const OWN_ECHO_TIMEOUT_MS = 10_000;
const MAX_TRAIL_POINTS = 30;
const MAX_LATENCY_SAMPLES = 10;
const MAX_DIAGNOSTIC_EVENTS = 50;
const MAX_PENDING_OWN_EVENTS = 32;

export const INITIAL_SESSION_SETTINGS: SessionSettings = {
  sendIntervalMs: DEFAULT_TIMINGS.sendIntervalMs,
  minIntervalMs: DEFAULT_TIMINGS.minIntervalMs,
  heartbeatMs: DEFAULT_TIMINGS.heartbeatMs,
  staleFadeMs: DEFAULT_TIMINGS.staleFadeMs,
  staleAfterMs: DEFAULT_TIMINGS.serverStaleMs,
  clientRemoveMs: DEFAULT_TIMINGS.clientRemoveMs,
};

export interface TrailPoint {
  lat: number;
  lng: number;
  receivedAt: number;
}

export interface PeerState {
  entry: PresenceEntry;
  /** Local client wall-clock timestamp when this entry arrived — used for fade/remove timers so clock skew cannot hide or keep peers. */
  localArrivedAt: number;
  isStale: boolean;
  trail: TrailPoint[];
}

export interface SelfLocalFix {
  lat: number;
  lng: number;
  accuracyM: number | null;
  headingDeg: number | null;
  speedMps: number | null;
  occurredAt: number;
  source: 'gps' | 'simulated';
}

export type OwnEchoStatus = 'idle' | 'pending' | 'confirmed' | 'unconfirmed';

export interface SelfEchoState {
  status: OwnEchoStatus;
  /** Local timestamp of the first unconfirmed send in the current unconfirmed streak. */
  unconfirmedSince: number | null;
  lastSentAt: number | null;
  lastSentEventId: string | null;
  /** Local timestamp of the last `ok: true` server ack for an own `location:update`. */
  lastAckedAt: number | null;
  lastConfirmedAt: number | null;
  lastConfirmedEventId: string | null;
  lastPartition: number | null;
  lastOffset: string | null;
  /** Rolling last 10 own-echo round-trip times (ms), measured strictly against this device's own clock. */
  latencySamples: number[];
  avgLatencyMs: number | null;
  /** Map of recently sent own eventIds -> local send timestamp (ms) for accurate same-device RTT. */
  pendingSentAt: Record<string, number>;
}

export type ConnectionState =
  'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'draining';

/**
 * Diagnostic event shown in the collapsible Event Log.
 * Raw coordinates are NEVER stored here (Non-Negotiable Rule #6).
 */
export interface DiagnosticEvent {
  id: string;
  at: number;
  kind: 'snapshot' | 'batch' | 'offline' | 'ack' | 'system';
  summary: string;
  meta?: string;
}

export interface PresenceStoreState {
  currentUserId: string | null;
  settings: SessionSettings;
  connectionState: ConnectionState;
  sessionExpired: boolean;
  isSharing: boolean;
  /** Live peers + echoed self, sourced ONLY from presence:snapshot, location:batch, and user:offline. */
  peers: Record<string, PeerState>;
  /** Local GPS/simulator fix drawn immediately for own marker while awaiting Kafka echo. */
  selfLocal: SelfLocalFix | null;
  selfEcho: SelfEchoState;
  eventsLog: DiagnosticEvent[];

  setCurrentUserId: (userId: string | null) => void;
  setSettings: (settings: SessionSettings) => void;
  setConnectionState: (state: ConnectionState) => void;
  setSessionExpired: (expired: boolean) => void;
  setSharing: (sharing: boolean) => void;
  setSelfLocal: (fix: SelfLocalFix | null) => void;
  recordOwnSend: (eventId: string, nowMs?: number) => void;
  recordOwnAck: (meta: { partition?: number; offset?: string; duplicate?: boolean }) => void;
  applySnapshot: (entries: PresenceEntry[], nowMs?: number) => void;
  applyBatch: (entries: PresenceEntry[], nowMs?: number) => void;
  applyUserOffline: (
    userId: string,
    reason: PresenceOfflineReason,
    nowMs?: number,
  ) => PeerState | null;
  sweepStale: (nowMs?: number) => { removedUserIds: string[]; markedUnconfirmed: boolean };
  pushDiagnostic: (event: Omit<DiagnosticEvent, 'id' | 'at'>, nowMs?: number) => void;
  reset: () => void;
}

function createInitialSelfEcho(): SelfEchoState {
  return {
    status: 'idle',
    unconfirmedSince: null,
    lastSentAt: null,
    lastSentEventId: null,
    lastAckedAt: null,
    lastConfirmedAt: null,
    lastConfirmedEventId: null,
    lastPartition: null,
    lastOffset: null,
    latencySamples: [],
    avgLatencyMs: null,
    pendingSentAt: {},
  };
}

let diagnosticSeq = 0;

function appendLog(
  existing: DiagnosticEvent[],
  item: Omit<DiagnosticEvent, 'id' | 'at'>,
  nowMs: number,
): DiagnosticEvent[] {
  diagnosticSeq += 1;
  const next: DiagnosticEvent = {
    id: `diag-${diagnosticSeq}`,
    at: nowMs,
    ...item,
  };
  const combined = [next, ...existing];
  return combined.length > MAX_DIAGNOSTIC_EVENTS
    ? combined.slice(0, MAX_DIAGNOSTIC_EVENTS)
    : combined;
}

function prunePendingMap(pending: Record<string, number>): Record<string, number> {
  const keys = Object.keys(pending);
  if (keys.length <= MAX_PENDING_OWN_EVENTS) return pending;
  const sorted = keys.sort((a, b) => (pending[a] ?? 0) - (pending[b] ?? 0));
  const dropCount = keys.length - MAX_PENDING_OWN_EVENTS;
  const next = { ...pending };
  for (let i = 0; i < dropCount; i++) {
    delete next[sorted[i]!];
  }
  return next;
}

export const usePresenceStore = create<PresenceStoreState>((set, get) => ({
  currentUserId: null,
  settings: { ...INITIAL_SESSION_SETTINGS },
  connectionState: 'idle',
  sessionExpired: false,
  isSharing: false,
  peers: {},
  selfLocal: null,
  selfEcho: createInitialSelfEcho(),
  eventsLog: [],

  setCurrentUserId: (userId) => set({ currentUserId: userId }),

  setSettings: (settings) => set({ settings }),

  setConnectionState: (connectionState) => set({ connectionState }),

  setSessionExpired: (sessionExpired) => set({ sessionExpired }),

  setSharing: (isSharing) =>
    set((state) => {
      if (!isSharing) {
        return {
          isSharing: false,
          selfLocal: null,
          selfEcho: {
            ...createInitialSelfEcho(),
            latencySamples: state.selfEcho.latencySamples,
            avgLatencyMs: state.selfEcho.avgLatencyMs,
          },
        };
      }
      return {
        isSharing: true,
        selfEcho:
          state.selfEcho.status === 'idle'
            ? { ...state.selfEcho, status: 'pending' }
            : state.selfEcho,
      };
    }),

  setSelfLocal: (selfLocal) => set({ selfLocal }),

  recordOwnSend: (eventId, nowMs = Date.now()) =>
    set((state) => {
      const nextPending = prunePendingMap({
        ...state.selfEcho.pendingSentAt,
        [eventId]: nowMs,
      });
      const alreadyUnconfirmed = state.selfEcho.status === 'unconfirmed';
      const unconfirmedSince = state.selfEcho.unconfirmedSince ?? nowMs;
      return {
        selfEcho: {
          ...state.selfEcho,
          status: alreadyUnconfirmed
            ? 'unconfirmed'
            : state.selfEcho.status === 'confirmed'
              ? 'confirmed'
              : 'pending',
          unconfirmedSince,
          lastSentAt: nowMs,
          lastSentEventId: eventId,
          pendingSentAt: nextPending,
        },
      };
    }),

  recordOwnAck: (meta) =>
    set((state) => {
      const nowMs = Date.now();
      if (meta.duplicate) {
        return {
          selfEcho: {
            ...state.selfEcho,
            lastAckedAt: nowMs,
          },
          eventsLog: appendLog(
            state.eventsLog,
            { kind: 'ack', summary: 'Duplicate update acknowledged' },
            nowMs,
          ),
        };
      }
      return {
        selfEcho: {
          ...state.selfEcho,
          lastAckedAt: nowMs,
          lastPartition: meta.partition ?? state.selfEcho.lastPartition,
          lastOffset: meta.offset ?? state.selfEcho.lastOffset,
        },
        eventsLog: appendLog(
          state.eventsLog,
          {
            kind: 'ack',
            summary: 'Kafka ack received',
            meta:
              meta.partition !== undefined && meta.offset !== undefined
                ? `p${meta.partition} @ ${meta.offset}`
                : undefined,
          },
          nowMs,
        ),
      };
    }),

  /**
   * Reconnect contract: presence:snapshot REPLACES the entire peer store.
   * Any peer missing from the snapshot is removed.
   */
  applySnapshot: (entries, nowMs = Date.now()) =>
    set((state) => {
      const nextPeers: Record<string, PeerState> = {};
      for (const entry of entries) {
        const prev = state.peers[entry.userId];
        const prevTrail = prev ? prev.trail : [];
        const lastTrail = prevTrail[prevTrail.length - 1];
        const trail =
          lastTrail && lastTrail.lat === entry.lat && lastTrail.lng === entry.lng
            ? prevTrail
            : [
                ...prevTrail,
                { lat: entry.lat, lng: entry.lng, receivedAt: entry.receivedAt },
              ].slice(-MAX_TRAIL_POINTS);
        nextPeers[entry.userId] = {
          entry,
          localArrivedAt: nowMs,
          isStale: false,
          trail,
        };
      }
      return {
        peers: nextPeers,
        eventsLog: appendLog(
          state.eventsLog,
          {
            kind: 'snapshot',
            summary: `Presence snapshot (${entries.length} live)`,
          },
          nowMs,
        ),
      };
    }),

  /**
   * Processes a Kafka-backed location:batch array.
   * Dedupe & ordering rule: ignore if same eventId as stored OR receivedAt < stored receivedAt.
   * Own echoed events also confirm the own marker and update same-device e2e latency.
   */
  applyBatch: (entries, nowMs = Date.now()) =>
    set((state) => {
      if (entries.length === 0) return state;

      let peersChanged = false;
      const nextPeers = { ...state.peers };
      let nextSelfEcho = state.selfEcho;
      let selfEchoChanged = false;
      let appliedCount = 0;

      for (const entry of entries) {
        const existing = nextPeers[entry.userId];
        if (existing) {
          if (existing.entry.eventId === entry.eventId) continue;
          if (entry.receivedAt < existing.entry.receivedAt) continue;
        }

        const prevTrail = existing?.trail ?? [];
        const trail = [
          ...prevTrail,
          { lat: entry.lat, lng: entry.lng, receivedAt: entry.receivedAt },
        ].slice(-MAX_TRAIL_POINTS);

        nextPeers[entry.userId] = {
          entry,
          localArrivedAt: nowMs,
          isStale: false,
          trail,
        };
        peersChanged = true;
        appliedCount += 1;

        // If this echoed entry belongs to the signed-in user, confirm own marker and measure
        // same-device round-trip latency (Socket.IO -> Kafka -> broadcaster -> Socket.IO).
        if (state.currentUserId && entry.userId === state.currentUserId) {
          const sentAt = nextSelfEcho.pendingSentAt[entry.eventId];
          const nextPending = { ...nextSelfEcho.pendingSentAt };
          delete nextPending[entry.eventId];

          let nextSamples = nextSelfEcho.latencySamples;
          let avgLatencyMs = nextSelfEcho.avgLatencyMs;

          if (sentAt !== undefined) {
            const rttMs = Math.max(0, Math.round(nowMs - sentAt));
            nextSamples = [...nextSamples, rttMs].slice(-MAX_LATENCY_SAMPLES);
            avgLatencyMs = Math.round(
              nextSamples.reduce((acc, v) => acc + v, 0) / nextSamples.length,
            );
          }

          nextSelfEcho = {
            ...nextSelfEcho,
            status: state.isSharing ? 'confirmed' : nextSelfEcho.status,
            unconfirmedSince: null,
            lastConfirmedAt: nowMs,
            lastConfirmedEventId: entry.eventId,
            lastPartition: entry.partition ?? nextSelfEcho.lastPartition,
            lastOffset: entry.offset ?? nextSelfEcho.lastOffset,
            latencySamples: nextSamples,
            avgLatencyMs,
            pendingSentAt: nextPending,
          };
          selfEchoChanged = true;
        }
      }

      if (!peersChanged && !selfEchoChanged) return state;

      const lastEntry = entries[entries.length - 1];
      const meta =
        lastEntry?.partition !== undefined && lastEntry?.offset !== undefined
          ? `p${lastEntry.partition} @ ${lastEntry.offset}`
          : undefined;

      return {
        peers: peersChanged ? nextPeers : state.peers,
        selfEcho: selfEchoChanged ? nextSelfEcho : state.selfEcho,
        eventsLog:
          appliedCount > 0
            ? appendLog(
                state.eventsLog,
                {
                  kind: 'batch',
                  summary: `location:batch (${appliedCount} update${appliedCount === 1 ? '' : 's'})`,
                  meta,
                },
                nowMs,
              )
            : state.eventsLog,
      };
    }),

  applyUserOffline: (userId, reason, nowMs = Date.now()) => {
    const existing = get().peers[userId] ?? null;
    set((state) => {
      if (!state.peers[userId]) return state;
      const nextPeers = { ...state.peers };
      delete nextPeers[userId];
      return {
        peers: nextPeers,
        eventsLog: appendLog(
          state.eventsLog,
          {
            kind: 'offline',
            summary: `${existing?.entry.displayName ?? userId} went offline`,
            meta: reason,
          },
          nowMs,
        ),
      };
    });
    return existing;
  },

  /**
   * Checks local arrival times against server-provided settings (staleFadeMs / clientRemoveMs)
   * and evaluates the 10 s own-marker echo confirmation timeout.
   */
  sweepStale: (nowMs = Date.now()) => {
    const state = get();
    const { staleFadeMs, clientRemoveMs } = state.settings;
    let peersChanged = false;
    const nextPeers: Record<string, PeerState> = {};
    const removedUserIds: string[] = [];

    for (const [userId, peer] of Object.entries(state.peers)) {
      const ageMs = nowMs - peer.localArrivedAt;
      if (ageMs >= clientRemoveMs) {
        removedUserIds.push(userId);
        peersChanged = true;
        continue;
      }
      const shouldBeStale = ageMs >= staleFadeMs;
      if (shouldBeStale !== peer.isStale) {
        nextPeers[userId] = { ...peer, isStale: shouldBeStale };
        peersChanged = true;
      } else {
        nextPeers[userId] = peer;
      }
    }

    // Own-marker echo check: while sharing, if we've sent an update and no echo has arrived
    // within OWN_ECHO_TIMEOUT_MS (10 s), mark the status pill "Not confirmed".
    let nextSelfEcho = state.selfEcho;
    let markedUnconfirmed = false;
    if (
      state.isSharing &&
      state.selfEcho.unconfirmedSince !== null &&
      state.selfEcho.status !== 'unconfirmed' &&
      nowMs - state.selfEcho.unconfirmedSince >= OWN_ECHO_TIMEOUT_MS
    ) {
      nextSelfEcho = { ...state.selfEcho, status: 'unconfirmed' };
      markedUnconfirmed = true;
    }

    if (peersChanged || markedUnconfirmed) {
      set({
        peers: peersChanged ? nextPeers : state.peers,
        selfEcho: markedUnconfirmed ? nextSelfEcho : state.selfEcho,
      });
    }

    return { removedUserIds, markedUnconfirmed };
  },

  pushDiagnostic: (event, nowMs = Date.now()) =>
    set((state) => ({
      eventsLog: appendLog(state.eventsLog, event, nowMs),
    })),

  reset: () =>
    set({
      currentUserId: null,
      settings: { ...INITIAL_SESSION_SETTINGS },
      connectionState: 'idle',
      sessionExpired: false,
      isSharing: false,
      peers: {},
      selfLocal: null,
      selfEcho: createInitialSelfEcho(),
      eventsLog: [],
    }),
}));
