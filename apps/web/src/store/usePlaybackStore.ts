import { create } from 'zustand';
import { PLAYBACK_SPEEDS, type PlaybackSpeed } from '../lib/history-playback.js';

export type PlaybackStatus = 'idle' | 'playing' | 'paused' | 'ended';

export interface PlaybackStoreState {
  open: boolean;
  status: PlaybackStatus;
  speed: PlaybackSpeed;
  progressMs: number;
  totalPlaybackMs: number;
  /** Incremented whenever the user explicitly seeks/steps/resets so rAF loops resync immediately. */
  seekNonce: number;

  openPlayback: (totalPlaybackMs: number) => void;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  setSpeed: (speed: PlaybackSpeed) => void;
  cycleSpeed: () => void;
  seek: (ms: number) => void;
  syncProgress: (ms: number, ended?: boolean) => void;
  close: () => void;
  reset: () => void;
}

export const usePlaybackStore = create<PlaybackStoreState>((set) => ({
  open: false,
  status: 'idle',
  speed: 1,
  progressMs: 0,
  totalPlaybackMs: 0,
  seekNonce: 0,

  openPlayback: (totalPlaybackMs) =>
    set((state) => {
      const safeTotal = Math.max(0, totalPlaybackMs);
      if (safeTotal <= 0) {
        return {
          open: false,
          status: 'idle',
          progressMs: 0,
          totalPlaybackMs: 0,
          seekNonce: state.seekNonce + 1,
        };
      }
      // Never autoplay on open (honours reduced motion & explicit user control).
      const clampedProgress = state.open ? Math.min(state.progressMs, safeTotal) : 0;
      const nextStatus: PlaybackStatus =
        state.open && state.status === 'playing'
          ? 'playing'
          : clampedProgress >= safeTotal
            ? 'ended'
            : 'paused';
      return {
        open: true,
        status: nextStatus,
        progressMs: clampedProgress,
        totalPlaybackMs: safeTotal,
        seekNonce: state.open ? state.seekNonce : state.seekNonce + 1,
      };
    }),

  play: () =>
    set((state) => {
      if (!state.open || state.totalPlaybackMs <= 0) return state;
      const restarting = state.status === 'ended' || state.progressMs >= state.totalPlaybackMs;
      return {
        status: 'playing',
        progressMs: restarting ? 0 : state.progressMs,
        seekNonce: restarting ? state.seekNonce + 1 : state.seekNonce,
      };
    }),

  pause: () =>
    set((state) => {
      if (state.status !== 'playing') return state;
      return { status: 'paused' };
    }),

  togglePlay: () =>
    set((state) => {
      if (!state.open || state.totalPlaybackMs <= 0) return state;
      if (state.status === 'playing') {
        return { status: 'paused' };
      }
      const restarting = state.status === 'ended' || state.progressMs >= state.totalPlaybackMs;
      return {
        status: 'playing',
        progressMs: restarting ? 0 : state.progressMs,
        seekNonce: restarting ? state.seekNonce + 1 : state.seekNonce,
      };
    }),

  setSpeed: (speed) => set({ speed }),

  cycleSpeed: () =>
    set((state) => {
      const idx = PLAYBACK_SPEEDS.indexOf(state.speed);
      const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length]!;
      return { speed: next };
    }),

  seek: (ms) =>
    set((state) => {
      const clamped = Math.max(0, Math.min(ms, state.totalPlaybackMs));
      const nextStatus: PlaybackStatus =
        clamped >= state.totalPlaybackMs
          ? 'ended'
          : state.status === 'ended'
            ? 'paused'
            : state.status;
      return {
        progressMs: clamped,
        status: nextStatus,
        seekNonce: state.seekNonce + 1,
      };
    }),

  syncProgress: (ms, ended = false) =>
    set((state) => {
      const clamped = Math.max(0, Math.min(ms, state.totalPlaybackMs));
      const isEnd = ended || clamped >= state.totalPlaybackMs;
      return {
        progressMs: clamped,
        status: isEnd ? 'ended' : state.status,
      };
    }),

  close: () =>
    set((state) => ({
      open: false,
      status: 'idle',
      progressMs: 0,
      seekNonce: state.seekNonce + 1,
    })),

  reset: () =>
    set((state) => ({
      open: false,
      status: 'idle',
      speed: 1,
      progressMs: 0,
      totalPlaybackMs: 0,
      seekNonce: state.seekNonce + 1,
    })),
}));
