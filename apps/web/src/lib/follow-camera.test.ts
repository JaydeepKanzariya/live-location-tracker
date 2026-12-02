import { describe, expect, it, vi } from 'vitest';
import { FollowCameraController, type CameraMapLike } from './follow-camera.js';

function createFakeMap() {
  const listeners = new Map<string, Set<() => void>>();
  const container = document.createElement('div');

  const emit = (event: string) => {
    listeners.get(event)?.forEach((fn) => fn());
  };

  const map: CameraMapLike & {
    emit: (event: string) => void;
    container: HTMLDivElement;
    panToMock: ReturnType<typeof vi.fn>;
    flyToMock: ReturnType<typeof vi.fn>;
    setViewMock: ReturnType<typeof vi.fn>;
  } = {
    container,
    emit,
    panToMock: vi.fn(() => {
      // Real Leaflet fires movestart synchronously on panTo, then moveend after animation
      emit('movestart');
    }),
    flyToMock: vi.fn(() => {
      emit('movestart');
      emit('zoomstart');
    }),
    setViewMock: vi.fn(() => {
      emit('movestart');
      emit('zoomstart');
      emit('moveend');
    }),
    panTo(latlng, options) {
      this.panToMock(latlng, options);
    },
    flyTo(latlng, zoom, options) {
      this.flyToMock(latlng, zoom, options);
    },
    setView(latlng, zoom, options) {
      this.setViewMock(latlng, zoom, options);
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    off(event, handler) {
      listeners.get(event)?.delete(handler);
    },
    getContainer: () => container,
  };

  return map;
}

describe('FollowCameraController', () => {
  it('keeps follow-me locked during programmatic panTo/flyTo via isProgrammaticMove', () => {
    const map = createFakeMap();
    const changes: boolean[] = [];
    const ctrl = new FollowCameraController({
      initialFollowing: true,
      onChange: (v) => changes.push(v),
    });
    ctrl.attach(map);

    expect(ctrl.followFix(23.02, 72.57)).toBe(true);
    expect(ctrl.isProgrammaticMove).toBe(true);
    expect(ctrl.isFollowing).toBe(true); // programmatic movestart must NOT unlock
    expect(changes).toEqual([]);

    // moveend clears the programmatic guard
    map.emit('moveend');
    expect(ctrl.isProgrammaticMove).toBe(false);
    expect(ctrl.isFollowing).toBe(true);

    // Programmatic recenter flyTo fires movestart + zoomstart, still stays locked
    ctrl.recenterOnSelf(23.025, 72.575, 16);
    expect(ctrl.isProgrammaticMove).toBe(true);
    expect(ctrl.isFollowing).toBe(true);
    map.emit('moveend');
    expect(ctrl.isProgrammaticMove).toBe(false);
  });

  it('releases follow-me immediately on manual drag, wheel, or user zoom', () => {
    const map = createFakeMap();
    const onChange = vi.fn();
    const ctrl = new FollowCameraController({ initialFollowing: true, onChange });
    ctrl.attach(map);

    // Manual drag releases lock
    map.emit('dragstart');
    expect(ctrl.isFollowing).toBe(false);
    expect(onChange).toHaveBeenCalledWith(false);
    expect(ctrl.followFix(23.03, 72.58)).toBe(false); // refuses to fight the user

    // Re-center re-locks
    ctrl.recenterOnSelf(23.03, 72.58);
    expect(ctrl.isFollowing).toBe(true);
    map.emit('moveend');

    // Manual wheel zoom releases lock
    map.container.dispatchEvent(new Event('wheel'));
    expect(ctrl.isFollowing).toBe(false);

    // Re-lock and test manual zoomstart (e.g. keyboard +/- zoom)
    ctrl.setFollowing(true);
    map.emit('zoomstart');
    expect(ctrl.isFollowing).toBe(false);
  });

  it('releases follow-me and flies smoothly (zoom 16, 1.2 s) when jumping to a peer, or jumps instantly with reduced motion', () => {
    const map = createFakeMap();
    let reduced = false;
    const ctrl = new FollowCameraController({
      initialFollowing: true,
      prefersReducedMotion: () => reduced,
    });
    ctrl.attach(map);

    ctrl.flyToPeer(23.04, 72.59);
    expect(ctrl.isFollowing).toBe(false);
    expect(map.flyToMock).toHaveBeenCalledWith([23.04, 72.59], 16, {
      duration: 1.2,
      easeLinearity: 0.25,
    });

    reduced = true;
    ctrl.recenterOnSelf(23.02, 72.57, 16);
    expect(ctrl.isFollowing).toBe(true);
    expect(map.setViewMock).toHaveBeenCalledWith([23.02, 72.57], 16, { animate: false });
  });
});
