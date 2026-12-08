import L from 'leaflet';
import { useEffect } from 'react';
import { MapContainer, Pane, TileLayer, useMap } from 'react-leaflet';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.js';
import { DEFAULT_CENTER, DEFAULT_ZOOM, PEER_HUES } from '../../lib/geo.js';
import type { ThemeMode } from '../../store/useUiStore.js';

export const BASEMAP_TILES = {
  dark: {
    base: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    reference:
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
  },
  light: {
    base: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    reference:
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
  },
} as const;

export const BASEMAP_ATTRIBUTION = 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, OpenStreetMap';

export interface BasemapLayersProps {
  theme: ThemeMode;
  /**
   * Opt-in separate Leaflet pane for the Esri Reference label layer so dark tile-pane
   * darkening does not dim place names. Defaults to `false` so LiveMap is untouched.
   */
  separateLabelPane?: boolean;
}

export function BasemapLayers({ theme, separateLabelPane = false }: BasemapLayersProps) {
  const tiles = theme === 'dark' ? BASEMAP_TILES.dark : BASEMAP_TILES.light;
  const referenceLayer = (
    <TileLayer
      key={`${theme}-ref`}
      url={tiles.reference}
      // Spread only when set: an explicit `pane: undefined` overrides Leaflet's default
      // 'tilePane' and makes the layer crash on add (LiveMap uses the default path).
      {...(separateLabelPane ? { pane: 'signal-preview-labels' } : {})}
      maxNativeZoom={16}
      maxZoom={20}
      opacity={theme === 'dark' ? (separateLabelPane ? 0.88 : 0.78) : 0.85}
    />
  );

  return (
    <>
      <TileLayer
        key={`${theme}-base`}
        url={tiles.base}
        attribution={BASEMAP_ATTRIBUTION}
        maxNativeZoom={16}
        maxZoom={20}
      />
      {separateLabelPane ? (
        <Pane name="signal-preview-labels" style={{ zIndex: 250, pointerEvents: 'none' }}>
          {referenceLayer}
        </Pane>
      ) : (
        referenceLayer
      )}
    </>
  );
}

interface PreviewPeerSpec {
  lat: number;
  lng: number;
  rx: number;
  ry: number;
  wx: number;
  wy: number;
  px: number;
  py: number;
  hue: number;
  rgb: readonly [number, number, number];
  pingPeriodMs: number;
  pingOffsetMs: number;
}

// sRGB equivalents of oklch(72% 0.12 <PEER_HUES>) so Canvas 2D alpha gradients work in every browser
const PEER_RGB: readonly (readonly [number, number, number])[] = [
  [190, 174, 84], // hue 95
  [118, 184, 118], // hue 140
  [76, 184, 176], // hue 180
  [82, 174, 212], // hue 220
  [126, 158, 226], // hue 260
  [174, 144, 218], // hue 300
  [212, 134, 178], // hue 340
];

const PREVIEW_PEERS: readonly PreviewPeerSpec[] = [
  {
    lat: DEFAULT_CENTER[0] + 0.006,
    lng: DEFAULT_CENTER[1] + 0.012,
    rx: 0.011,
    ry: 0.0075,
    wx: 0.00014,
    wy: 0.00021,
    px: 0.3,
    py: 1.1,
    hue: PEER_HUES[0]!,
    rgb: PEER_RGB[0]!,
    pingPeriodMs: 9800,
    pingOffsetMs: 1200,
  },
  {
    lat: DEFAULT_CENTER[0] - 0.004,
    lng: DEFAULT_CENTER[1] + 0.015,
    rx: 0.0095,
    ry: 0.0082,
    wx: 0.00017,
    wy: 0.00012,
    px: 1.8,
    py: 0.4,
    hue: PEER_HUES[1]!,
    rgb: PEER_RGB[1]!,
    pingPeriodMs: 11200,
    pingOffsetMs: 4100,
  },
  {
    lat: DEFAULT_CENTER[0] + 0.0085,
    lng: DEFAULT_CENTER[1] + 0.003,
    rx: 0.0105,
    ry: 0.0065,
    wx: 0.00013,
    wy: 0.00019,
    px: 2.7,
    py: 2.1,
    hue: PEER_HUES[2]!,
    rgb: PEER_RGB[2]!,
    pingPeriodMs: 10500,
    pingOffsetMs: 7300,
  },
  {
    lat: DEFAULT_CENTER[0] - 0.0075,
    lng: DEFAULT_CENTER[1] + 0.007,
    rx: 0.012,
    ry: 0.007,
    wx: 0.00016,
    wy: 0.00011,
    px: 4.0,
    py: 1.5,
    hue: PEER_HUES[3]!,
    rgb: PEER_RGB[3]!,
    pingPeriodMs: 12400,
    pingOffsetMs: 2800,
  },
  {
    lat: DEFAULT_CENTER[0] + 0.001,
    lng: DEFAULT_CENTER[1] + 0.02,
    rx: 0.009,
    ry: 0.0095,
    wx: 0.00015,
    wy: 0.00022,
    px: 5.1,
    py: 3.4,
    hue: PEER_HUES[4]!,
    rgb: PEER_RGB[4]!,
    pingPeriodMs: 9200,
    pingOffsetMs: 5600,
  },
  {
    lat: DEFAULT_CENTER[0] - 0.002,
    lng: DEFAULT_CENTER[1] - 0.004,
    rx: 0.0085,
    ry: 0.0075,
    wx: 0.00018,
    wy: 0.00013,
    px: 0.9,
    py: 4.2,
    hue: PEER_HUES[5]!,
    rgb: PEER_RGB[5]!,
    pingPeriodMs: 11800,
    pingOffsetMs: 8900,
  },
  {
    lat: DEFAULT_CENTER[0] + 0.011,
    lng: DEFAULT_CENTER[1] + 0.017,
    rx: 0.01,
    ry: 0.0068,
    wx: 0.00012,
    wy: 0.00018,
    px: 3.3,
    py: 0.7,
    hue: PEER_HUES[6]!,
    rgb: PEER_RGB[6]!,
    pingPeriodMs: 10900,
    pingOffsetMs: 500,
  },
  {
    lat: DEFAULT_CENTER[0] + 0.003,
    lng: DEFAULT_CENTER[1] + 0.008,
    rx: 0.0125,
    ry: 0.008,
    wx: 0.00011,
    wy: 0.00016,
    px: 2.1,
    py: 5.0,
    hue: PEER_HUES[2]!,
    rgb: PEER_RGB[2]!,
    pingPeriodMs: 13100,
    pingOffsetMs: 6200,
  },
  {
    lat: DEFAULT_CENTER[0] - 0.0095,
    lng: DEFAULT_CENTER[1] + 0.016,
    rx: 0.0088,
    ry: 0.0064,
    wx: 0.00019,
    wy: 0.00014,
    px: 4.7,
    py: 2.8,
    hue: PEER_HUES[4]!,
    rgb: PEER_RGB[4]!,
    pingPeriodMs: 10100,
    pingOffsetMs: 3400,
  },
];

function samplePeerPosition(spec: PreviewPeerSpec, tMs: number): [number, number] {
  const tx = spec.px + tMs * spec.wx;
  const ty = spec.py + tMs * spec.wy;
  const lat = spec.lat + Math.sin(ty) * spec.ry + Math.sin(ty * 0.5 + spec.px) * spec.ry * 0.25;
  const lng = spec.lng + Math.cos(tx) * spec.rx + Math.cos(tx * 0.5 + spec.py) * spec.rx * 0.2;
  return [lat, lng];
}

const TRAIL_STEPS = 24;
const TRAIL_STEP_MS = 230;
const PING_DURATION_MS = 1600;
const MAX_CANVAS_DPR = 1.5;

/**
 * Purely client-side animated peers for the signed-out login gate (DESIGN.md §9).
 * Uses zero network requests and zero Socket.IO connections.
 * Draws glowing dots, fading comet trails, and occasional soft ping rings onto a
 * DPR-capped (<= 1.5) Leaflet overlay canvas; falls back to static circleMarkers
 * when prefers-reduced-motion is active or Canvas 2D is unavailable.
 */
function LoginPreviewDots({ theme }: { theme: ThemeMode }) {
  const map = useMap();
  const reducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    const mountStaticFallback = () => {
      const markers = PREVIEW_PEERS.map((s) =>
        L.circleMarker(samplePeerPosition(s, 0), {
          radius: 5.5,
          color: `oklch(72% 0.12 ${s.hue})`,
          fillColor: `oklch(72% 0.12 ${s.hue})`,
          fillOpacity: 0.85,
          weight: 2,
          opacity: 0.9,
          interactive: false,
        }).addTo(map),
      );
      return () => markers.forEach((m) => m.remove());
    };

    if (reducedMotion) {
      return mountStaticFallback();
    }

    const overlayPane = map.getPanes().overlayPane;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!overlayPane || !ctx) {
      return mountStaticFallback();
    }

    canvas.className = 'leaflet-zoom-animated';
    canvas.style.position = 'absolute';
    canvas.style.top = '0';
    canvas.style.left = '0';
    canvas.style.pointerEvents = 'none';
    canvas.setAttribute('aria-hidden', 'true');
    overlayPane.appendChild(canvas);

    let width = 0;
    let height = 0;
    let dpr = 1;
    let isZooming = false;
    let raf = 0;
    let elapsedMs = 0;
    let lastFrameTs = performance.now();

    const syncCanvasSize = () => {
      const size = map.getSize();
      dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);
      width = Math.max(1, size.x);
      height = Math.max(1, size.y);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const drawFrame = (tMs: number) => {
      if (isZooming) return;

      const topLeft = map.containerPointToLayerPoint([0, 0]);
      L.DomUtil.setPosition(canvas, topLeft);

      ctx.clearRect(0, 0, width, height);
      const isDark = theme === 'dark';

      for (const peer of PREVIEW_PEERS) {
        const [r, g, b] = peer.rgb;

        // 1. Fading comet trail sampled analytically backward along the curve
        let prevPt = map.latLngToContainerPoint(
          samplePeerPosition(peer, tMs - TRAIL_STEPS * TRAIL_STEP_MS),
        );
        ctx.lineCap = 'round';
        for (let step = TRAIL_STEPS - 1; step >= 0; step--) {
          const pt = map.latLngToContainerPoint(
            samplePeerPosition(peer, tMs - step * TRAIL_STEP_MS),
          );
          const progress = 1 - step / TRAIL_STEPS; // 0 at tail -> 1 at head
          const alpha = progress * progress * (isDark ? 0.52 : 0.42);
          ctx.beginPath();
          ctx.moveTo(prevPt.x, prevPt.y);
          ctx.lineTo(pt.x, pt.y);
          ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 0.7 + progress * 2.1;
          ctx.stroke();
          prevPt = pt;
        }

        const head = prevPt;

        // 2. Occasional soft ping ring
        const cyclePos = (tMs + peer.pingOffsetMs) % peer.pingPeriodMs;
        if (cyclePos >= 0 && cyclePos < PING_DURATION_MS) {
          const p = cyclePos / PING_DURATION_MS;
          const eased = 1 - (1 - p) * (1 - p);
          const ringRadius = 5 + eased * 18;
          const ringAlpha = (1 - p) * (isDark ? 0.46 : 0.36);
          ctx.beginPath();
          ctx.arc(head.x, head.y, ringRadius, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${ringAlpha.toFixed(3)})`;
          ctx.lineWidth = 1.25;
          ctx.stroke();
        }

        // 3. Soft radial outer glow
        const halo = ctx.createRadialGradient(head.x, head.y, 1, head.x, head.y, 14);
        halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${isDark ? 0.32 : 0.24})`);
        halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
        ctx.beginPath();
        ctx.arc(head.x, head.y, 14, 0, Math.PI * 2);
        ctx.fillStyle = halo;
        ctx.fill();

        // 4. Crisp peer dot + bright inner core
        ctx.beginPath();
        ctx.arc(head.x, head.y, 4.4, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.94)`;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(head.x, head.y, 1.7, 0, Math.PI * 2);
        ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.72)' : 'rgba(255, 255, 255, 0.88)';
        ctx.fill();
      }
    };

    const tick = (now: number) => {
      if (document.hidden) {
        raf = 0;
        return;
      }
      const delta = Math.min(now - lastFrameTs, 100);
      lastFrameTs = now;
      elapsedMs += delta;
      drawFrame(elapsedMs);
      raf = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (raf !== 0 || document.hidden) return;
      lastFrameTs = performance.now();
      raf = requestAnimationFrame(tick);
    };

    const stopLoop = () => {
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        drawFrame(elapsedMs);
        startLoop();
      }
    };

    const onMove = () => drawFrame(elapsedMs);
    const onResize = () => {
      syncCanvasSize();
      drawFrame(elapsedMs);
    };
    const onZoomStart = () => {
      isZooming = true;
    };
    const onZoomEnd = () => {
      isZooming = false;
      syncCanvasSize();
      drawFrame(elapsedMs);
    };

    syncCanvasSize();
    drawFrame(elapsedMs);
    startLoop();

    map.on('move', onMove);
    map.on('viewreset', onResize);
    map.on('resize', onResize);
    map.on('zoomstart', onZoomStart);
    map.on('zoomend', onZoomEnd);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      stopLoop();
      map.off('move', onMove);
      map.off('viewreset', onResize);
      map.off('resize', onResize);
      map.off('zoomstart', onZoomStart);
      map.off('zoomend', onZoomEnd);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      canvas.remove();
    };
  }, [map, reducedMotion, theme]);

  return null;
}

export interface PreviewMapProps {
  theme?: ThemeMode;
  fadeTiles?: boolean;
  separateLabelPane?: boolean;
}

export function PreviewMap({
  theme = 'dark',
  fadeTiles = true,
  separateLabelPane = true,
}: PreviewMapProps) {
  return (
    <div
      className={`fixed inset-0 z-0 isolate h-[100dvh] w-screen ${theme === 'dark' ? 'signal-login-dark signal-map-dark' : 'signal-map-light'}${fadeTiles ? ' signal-preview-fade' : ''}`}
      data-testid="preview-map-container"
    >
      <MapContainer
        center={[DEFAULT_CENTER[0], DEFAULT_CENTER[1]]}
        zoom={DEFAULT_ZOOM}
        zoomControl={false}
        className="h-full w-full"
        attributionControl={true}
      >
        <BasemapLayers theme={theme} separateLabelPane={separateLabelPane} />
        <LoginPreviewDots theme={theme} />
      </MapContainer>
    </div>
  );
}
