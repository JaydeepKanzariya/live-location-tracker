import { beforeEach, describe, expect, it } from 'vitest';
import { usePlaybackStore } from './usePlaybackStore.js';

describe('[F10][C-playback] usePlaybackStore state machine', () => {
  beforeEach(() => {
    usePlaybackStore.getState().reset();
  });

  it('[F10][C-playback] opens paused (never autoplays), plays, pauses, cycles speed, seeks, ends, and restarts', () => {
    const store = usePlaybackStore.getState();

    store.openPlayback(60_000);
    expect(usePlaybackStore.getState()).toMatchObject({
      open: true,
      status: 'paused',
      speed: 1,
      progressMs: 0,
      totalPlaybackMs: 60_000,
    });

    // Play -> Pause
    usePlaybackStore.getState().play();
    expect(usePlaybackStore.getState().status).toBe('playing');

    usePlaybackStore.getState().pause();
    expect(usePlaybackStore.getState().status).toBe('paused');

    // Cycle speed 1 -> 4 -> 16 -> 64 -> 1
    usePlaybackStore.getState().cycleSpeed();
    expect(usePlaybackStore.getState().speed).toBe(4);
    usePlaybackStore.getState().cycleSpeed();
    expect(usePlaybackStore.getState().speed).toBe(16);
    usePlaybackStore.getState().cycleSpeed();
    expect(usePlaybackStore.getState().speed).toBe(64);
    usePlaybackStore.getState().cycleSpeed();
    expect(usePlaybackStore.getState().speed).toBe(1);

    // Seek clamps inside [0, totalPlaybackMs] and bumps seekNonce
    const nonceBefore = usePlaybackStore.getState().seekNonce;
    usePlaybackStore.getState().seek(25_000);
    expect(usePlaybackStore.getState().progressMs).toBe(25_000);
    expect(usePlaybackStore.getState().seekNonce).toBe(nonceBefore + 1);

    // Reaching end transitions to 'ended'
    usePlaybackStore.getState().play();
    usePlaybackStore.getState().syncProgress(60_000, true);
    expect(usePlaybackStore.getState().status).toBe('ended');
    expect(usePlaybackStore.getState().progressMs).toBe(60_000);

    // Playing again from 'ended' restarts cleanly at 0
    usePlaybackStore.getState().togglePlay();
    expect(usePlaybackStore.getState().status).toBe('playing');
    expect(usePlaybackStore.getState().progressMs).toBe(0);
  });

  it('[F10][C-playback] cleans up completely on close and reset', () => {
    usePlaybackStore.getState().openPlayback(30_000);
    usePlaybackStore.getState().setSpeed(16);
    usePlaybackStore.getState().play();
    usePlaybackStore.getState().syncProgress(12_000);

    usePlaybackStore.getState().close();
    expect(usePlaybackStore.getState()).toMatchObject({
      open: false,
      status: 'idle',
      progressMs: 0,
    });

    usePlaybackStore.getState().reset();
    expect(usePlaybackStore.getState()).toMatchObject({
      open: false,
      status: 'idle',
      speed: 1,
      progressMs: 0,
      totalPlaybackMs: 0,
    });
  });
});
