import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import type { HistoryFeature } from '../../api/history.js';
import { getPrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.js';
import {
  formatPlaybackTime,
  samplePlaybackState,
  stepPlaybackPoint,
  trailSpansMultipleDays,
  type PlaybackTimeline,
} from '../../lib/history-playback.js';
import { usePlaybackStore } from '../../store/usePlaybackStore.js';

export interface HistoryTrailLayerProps {
  visible: boolean;
  data: HistoryFeature | undefined;
  timeline: PlaybackTimeline | null;
  playbackOpen: boolean;
}

function buildPlayheadIcon(timeLabel: string): L.DivIcon {
  return L.divIcon({
    className: 'signal-marker-wrapper',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
    html: `<div class="signal-playback-head" data-testid="playback-head-marker" data-playback-time="${timeLabel}" role="img" aria-label="History playback position"></div>`,
  });
}

/**
 * Renders the signed-in user's stored history trail from GET /api/locations/history.
 * - Static mode: SVG renderer animates `stroke-dashoffset` -> 0 once per toggle (~1.2 s),
 *   then settles to dashed (DESIGN.md §6 & §7).
 * - Playback mode: draws travelled path solid (`var(--accent)`), remaining path dimmed dashed,
 *   and drives the playhead imperatively via `requestAnimationFrame` (or discrete point steps
 *   under `prefers-reduced-motion`) with zero per-frame React re-renders.
 */
export function HistoryTrailLayer({
  visible,
  data,
  timeline,
  playbackOpen,
}: HistoryTrailLayerProps) {
  const map = useMap();
  const hasAnimatedThisToggleRef = useRef(false);

  useEffect(() => {
    if (!visible) {
      hasAnimatedThisToggleRef.current = false;
      return;
    }

    const coords = data?.geometry?.coordinates;
    if (!coords || coords.length < 2) return;

    const latLngs: [number, number][] = coords.map(([lng, lat]) => [lat, lng]);
    const timestamps = data.properties.timestamps;

    const svgRenderer = L.svg();
    const group = L.layerGroup().addTo(map);

    // Start & end endpoint dots with hover timestamps
    const startPt = latLngs[0]!;
    const endPt = latLngs[latLngs.length - 1]!;
    const startMs = timestamps[0] ? Date.parse(timestamps[0]) : Number.NaN;
    const endMs = timestamps[timestamps.length - 1]
      ? Date.parse(timestamps[timestamps.length - 1]!)
      : Number.NaN;
    const includeDateInTooltips =
      timeline?.spansMultipleDays ??
      (Number.isFinite(startMs) && Number.isFinite(endMs)
        ? trailSpansMultipleDays(startMs, endMs)
        : false);
    const startLabel = Number.isFinite(startMs)
      ? formatPlaybackTime(startMs, includeDateInTooltips)
      : 'Start';
    const endLabel = Number.isFinite(endMs)
      ? formatPlaybackTime(endMs, includeDateInTooltips)
      : 'Latest';

    L.circleMarker(startPt, {
      renderer: svgRenderer,
      radius: 5,
      color: 'var(--bg)',
      weight: 2,
      fillColor: 'var(--text)',
      fillOpacity: 1,
    })
      .bindTooltip(`Start · ${startLabel}`, { direction: 'top', offset: [0, -6] })
      .addTo(group);

    L.circleMarker(endPt, {
      renderer: svgRenderer,
      radius: 6,
      color: 'var(--bg)',
      weight: 2,
      fillColor: 'var(--accent)',
      fillOpacity: 1,
    })
      .bindTooltip(`Latest · ${endLabel}`, { direction: 'top', offset: [0, -6] })
      .addTo(group);

    // PLAYBACK MODE: static dimmed dashed full trail + chunked solid travelled polylines + rAF playhead
    if (playbackOpen && timeline) {
      const CHUNK_SEGMENTS = 48;
      const allLatLngs: L.LatLng[] = timeline.points.map((p) => L.latLng(p.lat, p.lng));
      const initialMs = usePlaybackStore.getState().progressMs;
      const initialSample = samplePlaybackState(timeline, initialMs);
      const initialTimeLabel = formatPlaybackTime(initialSample.timeMs, timeline.spansMultipleDays);

      // Draw the full dimmed dashed remaining trail ONCE so Leaflet never re-projects all 1,000 points per frame.
      L.polyline(allLatLngs, {
        renderer: svgRenderer,
        color: 'var(--accent)',
        weight: 3,
        opacity: 0.32,
        dashArray: '5 7',
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(group);

      const travelledStyle: L.PolylineOptions = {
        renderer: svgRenderer,
        color: 'var(--accent)',
        weight: 3.5,
        opacity: 1,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      };

      // Cache completed chunks of <= 48 segments so each animation frame updates only the active partial chunk.
      const totalChunks = Math.ceil(timeline.segments.length / CHUNK_SEGMENTS);
      const completedChunkLayers: Array<L.Polyline | null> = new Array<L.Polyline | null>(
        totalChunks,
      ).fill(null);
      let visibleCompletedChunks = 0;

      const getOrCreateChunkLayer = (chunkIdx: number): L.Polyline => {
        let layer = completedChunkLayers[chunkIdx];
        if (!layer) {
          const startVertex = chunkIdx * CHUNK_SEGMENTS;
          const endVertex = Math.min((chunkIdx + 1) * CHUNK_SEGMENTS, allLatLngs.length - 1);
          layer = L.polyline(allLatLngs.slice(startVertex, endVertex + 1), travelledStyle);
          completedChunkLayers[chunkIdx] = layer;
        }
        return layer;
      };

      const activeChunkLine = L.polyline([], travelledStyle).addTo(group);

      const playheadMarker = L.marker([initialSample.lat, initialSample.lng], {
        icon: buildPlayheadIcon(initialTimeLabel),
        zIndexOffset: 1_100,
        interactive: false,
      }).addTo(group);

      let currentMs = initialMs;
      let lastSeekNonce = usePlaybackStore.getState().seekNonce;
      let rafId = 0;
      let stepTimer: ReturnType<typeof setTimeout> | null = null;
      let lastFrameTs = 0;
      let lastUiSyncTs = 0;
      let cachedHeadEl: HTMLElement | null = null;
      let lastFormattedTime = initialTimeLabel;

      const renderAt = (ms: number) => {
        const sample = samplePlaybackState(timeline, ms);
        const targetChunk = Math.floor(sample.segmentIndex / CHUNK_SEGMENTS);

        while (visibleCompletedChunks < targetChunk) {
          getOrCreateChunkLayer(visibleCompletedChunks).addTo(group);
          visibleCompletedChunks++;
        }
        while (visibleCompletedChunks > targetChunk) {
          visibleCompletedChunks--;
          const layer = completedChunkLayers[visibleCompletedChunks];
          if (layer) group.removeLayer(layer);
        }

        const chunkStartVertex = targetChunk * CHUNK_SEGMENTS;
        const activeCoords: L.LatLng[] = [];
        for (let i = chunkStartVertex; i <= sample.segmentIndex; i++) {
          activeCoords.push(allLatLngs[i]!);
        }
        if (sample.segmentFraction > 0) {
          activeCoords.push(L.latLng(sample.lat, sample.lng));
        }
        activeChunkLine.setLatLngs(activeCoords);
        playheadMarker.setLatLng([sample.lat, sample.lng]);

        const formattedTime = formatPlaybackTime(sample.timeMs, timeline.spansMultipleDays);
        if (formattedTime !== lastFormattedTime) {
          lastFormattedTime = formattedTime;
          if (!cachedHeadEl) {
            cachedHeadEl =
              playheadMarker
                .getElement()
                ?.querySelector<HTMLElement>('[data-testid="playback-head-marker"]') ?? null;
          }
          if (cachedHeadEl) {
            cachedHeadEl.dataset['playbackTime'] = formattedTime;
          }
        }
      };

      const stopLoop = () => {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (stepTimer !== null) {
          clearTimeout(stepTimer);
          stepTimer = null;
        }
      };

      const scheduleReducedMotionStep = () => {
        const state = usePlaybackStore.getState();
        if (state.status !== 'playing' || !state.open) return;

        const nextMs = stepPlaybackPoint(timeline, currentMs, 1);
        const stepDelta = Math.max(200, nextMs - currentMs);
        const delayMs = Math.max(220, Math.min(900, Math.round(stepDelta / state.speed)));

        stepTimer = setTimeout(() => {
          stepTimer = null;
          const latest = usePlaybackStore.getState();
          if (latest.status !== 'playing' || !latest.open) return;
          currentMs = nextMs;
          renderAt(currentMs);
          const ended = currentMs >= timeline.totalPlaybackMs;
          latest.syncProgress(currentMs, ended);
          if (!ended) {
            scheduleReducedMotionStep();
          }
        }, delayMs);
      };

      const tickRaf = (now: number) => {
        const state = usePlaybackStore.getState();
        if (state.status !== 'playing' || !state.open) {
          rafId = 0;
          return;
        }

        const dt = lastFrameTs > 0 ? Math.min(now - lastFrameTs, 100) : 16;
        lastFrameTs = now;
        currentMs = Math.min(timeline.totalPlaybackMs, currentMs + dt * state.speed);
        renderAt(currentMs);

        const ended = currentMs >= timeline.totalPlaybackMs;
        if (ended || now - lastUiSyncTs >= 90) {
          lastUiSyncTs = now;
          state.syncProgress(currentMs, ended);
        }

        if (!ended) {
          rafId = requestAnimationFrame(tickRaf);
        } else {
          rafId = 0;
        }
      };

      const syncFromStore = () => {
        const state = usePlaybackStore.getState();

        // Explicit user seek/step/restart: snap playhead immediately
        if (state.seekNonce !== lastSeekNonce) {
          lastSeekNonce = state.seekNonce;
          currentMs = state.progressMs;
          renderAt(currentMs);
        }

        if (state.status === 'playing' && state.open) {
          if (getPrefersReducedMotion()) {
            if (rafId !== 0) {
              cancelAnimationFrame(rafId);
              rafId = 0;
            }
            if (stepTimer === null) {
              scheduleReducedMotionStep();
            }
          } else if (rafId === 0) {
            lastFrameTs = performance.now();
            lastUiSyncTs = lastFrameTs;
            rafId = requestAnimationFrame(tickRaf);
          }
        } else {
          stopLoop();
        }
      };

      renderAt(currentMs);
      syncFromStore();
      const unsub = usePlaybackStore.subscribe(syncFromStore);

      return () => {
        unsub();
        stopLoop();
        group.remove();
      };
    }

    // STATIC MODE: single dashed polyline with once-per-toggle draw-in animation
    const polyline = L.polyline(latLngs, {
      renderer: svgRenderer,
      color: 'var(--accent)',
      weight: 3,
      opacity: 0.9,
      dashArray: '6 8',
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(group);

    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    if (!hasAnimatedThisToggleRef.current && !getPrefersReducedMotion()) {
      hasAnimatedThisToggleRef.current = true;
      const el = polyline.getElement();
      if (el instanceof SVGPathElement && typeof el.getTotalLength === 'function') {
        const len = el.getTotalLength();
        if (len > 0) {
          el.style.strokeDasharray = `${len} ${len}`;
          el.style.strokeDashoffset = `${len}`;
          el.getBoundingClientRect(); // force layout before transition
          el.style.transition = 'stroke-dashoffset 1200ms cubic-bezier(0.65, 0, 0.35, 1)';
          el.style.strokeDashoffset = '0';
          settleTimer = setTimeout(() => {
            el.style.transition = '';
            el.style.strokeDasharray = '6 8';
            el.style.strokeDashoffset = '';
          }, 1_250);
        }
      }
    }

    return () => {
      if (settleTimer) clearTimeout(settleTimer);
      group.remove();
    };
  }, [visible, data, timeline, playbackOpen, map]);

  return null;
}
