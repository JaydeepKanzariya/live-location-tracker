import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import type { HistoryFeature } from '../../api/history.js';
import { getPrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.js';

export interface HistoryTrailLayerProps {
  visible: boolean;
  data: HistoryFeature | undefined;
}

/**
 * Renders the signed-in user's stored history trail from GET /api/locations/history.
 * Uses Leaflet's SVG renderer so we can animate `stroke-dashoffset` -> 0 once per toggle
 * over ~1.2 s (`--ease-move`), then settle into the dashed style (DESIGN.md §6 & §7).
 */
export function HistoryTrailLayer({ visible, data }: HistoryTrailLayerProps) {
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

    const polyline = L.polyline(latLngs, {
      renderer: svgRenderer,
      color: 'var(--accent)',
      weight: 3,
      opacity: 0.9,
      dashArray: '6 8',
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(group);

    // Start & end markers with timestamp tooltips on hover
    const startPt = latLngs[0]!;
    const endPt = latLngs[latLngs.length - 1]!;
    const startLabel = timestamps[0] ? new Date(timestamps[0]).toLocaleTimeString() : 'Start';
    const endLabel = timestamps[timestamps.length - 1]
      ? new Date(timestamps[timestamps.length - 1]!).toLocaleTimeString()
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

    // Draw-in animation: once per toggle, skipped on prefers-reduced-motion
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
  }, [visible, data, map]);

  return null;
}
