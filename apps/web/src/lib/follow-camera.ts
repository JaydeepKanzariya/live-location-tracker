/**
 * Minimal map interface matching Leaflet's L.Map camera methods + event lifecycle.
 * Decoupled from DOM so the follow-me camera lock and `isProgrammaticMove` guard
 * can be rigorously unit-tested without a real browser canvas.
 */
export interface CameraMapLike {
  panTo(latlng: [number, number], options?: { animate?: boolean; duration?: number }): unknown;
  flyTo(
    latlng: [number, number],
    zoom?: number,
    options?: { animate?: boolean; duration?: number; easeLinearity?: number },
  ): unknown;
  setView(latlng: [number, number], zoom?: number, options?: { animate?: boolean }): unknown;
  on(event: string, handler: () => void): unknown;
  off(event: string, handler: () => void): unknown;
  getContainer?: () => HTMLElement | null;
}

export interface FollowCameraOptions {
  initialFollowing?: boolean;
  prefersReducedMotion?: () => boolean;
  onChange?: (isFollowing: boolean) => void;
}

/**
 * Follow-me camera lock (DESIGN.md §6.1):
 * - Keeps the user centred while sharing (`panTo` 400 ms).
 * - Immediately releases when the user pans, drags, zooms, wheels, or touches the map.
 * - Sets `isProgrammaticMove` around every programmatic panTo/flyTo/setView so Leaflet's
 *   own `movestart` / `zoomstart` events never unlock the camera by mistake.
 */
export class FollowCameraController {
  private map: CameraMapLike | null = null;
  private _isFollowing: boolean;
  private _isProgrammaticMove = false;
  private userPointerActive = false;
  private readonly prefersReducedMotion: () => boolean;
  private readonly onChange?: (isFollowing: boolean) => void;

  private readonly handleDragStart = () => {
    this.release();
  };

  private readonly handleZoomStart = () => {
    if (this._isProgrammaticMove && !this.userPointerActive) return;
    this.release();
  };

  private readonly handleMoveStart = () => {
    if (this._isProgrammaticMove && !this.userPointerActive) return;
    if (this.userPointerActive) {
      this.release();
    }
  };

  private readonly handleMoveEnd = () => {
    this._isProgrammaticMove = false;
    this.userPointerActive = false;
  };

  private readonly handlePointerDown = () => {
    this.userPointerActive = true;
  };

  private readonly handleWheel = () => {
    this.userPointerActive = true;
    this.release();
  };

  constructor(options: FollowCameraOptions = {}) {
    this._isFollowing = options.initialFollowing ?? true;
    this.prefersReducedMotion = options.prefersReducedMotion ?? (() => false);
    this.onChange = options.onChange;
  }

  get isFollowing(): boolean {
    return this._isFollowing;
  }

  get isProgrammaticMove(): boolean {
    return this._isProgrammaticMove;
  }

  attach(map: CameraMapLike): void {
    if (this.map === map) return;
    this.detach();
    this.map = map;
    map.on('dragstart', this.handleDragStart);
    map.on('zoomstart', this.handleZoomStart);
    map.on('movestart', this.handleMoveStart);
    map.on('moveend', this.handleMoveEnd);
    map.on('zoomend', this.handleMoveEnd);

    const container = map.getContainer?.();
    if (container) {
      container.addEventListener('mousedown', this.handlePointerDown, { passive: true });
      container.addEventListener('touchstart', this.handlePointerDown, { passive: true });
      container.addEventListener('wheel', this.handleWheel, { passive: true });
    }
  }

  detach(): void {
    if (!this.map) return;
    this.map.off('dragstart', this.handleDragStart);
    this.map.off('zoomstart', this.handleZoomStart);
    this.map.off('movestart', this.handleMoveStart);
    this.map.off('moveend', this.handleMoveEnd);
    this.map.off('zoomend', this.handleMoveEnd);

    const container = this.map.getContainer?.();
    if (container) {
      container.removeEventListener('mousedown', this.handlePointerDown);
      container.removeEventListener('touchstart', this.handlePointerDown);
      container.removeEventListener('wheel', this.handleWheel);
    }
    this.map = null;
    this._isProgrammaticMove = false;
    this.userPointerActive = false;
  }

  setFollowing(next: boolean): void {
    if (this._isFollowing === next) return;
    this._isFollowing = next;
    this.onChange?.(next);
  }

  release(): void {
    this.setFollowing(false);
  }

  /**
   * Pans to the user's latest fix if and only if follow-me lock is active.
   */
  followFix(lat: number, lng: number): boolean {
    if (!this._isFollowing || !this.map) return false;
    this.runProgrammatic(() => {
      const reduced = this.prefersReducedMotion();
      this.map!.panTo([lat, lng], reduced ? { animate: false } : { animate: true, duration: 0.4 });
    });
    return true;
  }

  /**
   * Re-enables follow-me and smoothly flies back to the user's position.
   */
  recenterOnSelf(lat: number, lng: number, zoom = 16): void {
    this.setFollowing(true);
    if (!this.map) return;
    this.runProgrammatic(() => {
      if (this.prefersReducedMotion()) {
        this.map!.setView([lat, lng], zoom, { animate: false });
      } else {
        this.map!.flyTo([lat, lng], zoom, { duration: 1.2, easeLinearity: 0.25 });
      }
    });
  }

  /**
   * Releases follow-me and flies to a selected peer (DESIGN.md §6.1: flyTo zoom 16, 1.2 s).
   */
  flyToPeer(lat: number, lng: number, zoom = 16): void {
    this.release();
    if (!this.map) return;
    this.runProgrammatic(() => {
      if (this.prefersReducedMotion()) {
        this.map!.setView([lat, lng], zoom, { animate: false });
      } else {
        this.map!.flyTo([lat, lng], zoom, { duration: 1.2, easeLinearity: 0.25 });
      }
    });
  }

  private runProgrammatic(fn: () => void): void {
    this._isProgrammaticMove = true;
    this.userPointerActive = false;
    try {
      fn();
    } catch {
      this._isProgrammaticMove = false;
    }
  }
}
