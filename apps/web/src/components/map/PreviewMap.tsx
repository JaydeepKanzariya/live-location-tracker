import L from 'leaflet';
import { useEffect } from 'react';
import { MapContainer, TileLayer, useMap } from 'react-leaflet';
import { getPrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.js';
import { DEFAULT_CENTER, DEFAULT_ZOOM, PEER_HUES } from '../../lib/geo.js';
import type { ThemeMode } from '../../store/useUiStore.js';

export const CARTO_TILES = {
  dark: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
  light: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
} as const;

export const CARTO_ATTRIBUTION = '&copy; OpenStreetMap contributors &copy; CARTO';

/**
 * Purely client-side drifting dots for the signed-out login gate (DESIGN.md §9).
 * Uses zero network requests and zero Socket.IO connections.
 */
function LoginPreviewDots() {
  const map = useMap();

  useEffect(() => {
    const specs = [
      {
        lat: DEFAULT_CENTER[0] + 0.004,
        lng: DEFAULT_CENTER[1] + 0.009,
        r: 0.0022,
        speed: 0.00022,
        phase: 0.2,
        hue: PEER_HUES[0]!,
      },
      {
        lat: DEFAULT_CENTER[0] - 0.003,
        lng: DEFAULT_CENTER[1] + 0.012,
        r: 0.0018,
        speed: 0.00018,
        phase: 1.4,
        hue: PEER_HUES[1]!,
      },
      {
        lat: DEFAULT_CENTER[0] + 0.006,
        lng: DEFAULT_CENTER[1] + 0.002,
        r: 0.0025,
        speed: 0.00016,
        phase: 2.6,
        hue: PEER_HUES[2]!,
      },
      {
        lat: DEFAULT_CENTER[0] - 0.005,
        lng: DEFAULT_CENTER[1] + 0.005,
        r: 0.002,
        speed: 0.00021,
        phase: 3.8,
        hue: PEER_HUES[3]!,
      },
      {
        lat: DEFAULT_CENTER[0] + 0.001,
        lng: DEFAULT_CENTER[1] + 0.015,
        r: 0.0016,
        speed: 0.00019,
        phase: 4.5,
        hue: PEER_HUES[4]!,
      },
      {
        lat: DEFAULT_CENTER[0] - 0.001,
        lng: DEFAULT_CENTER[1] - 0.004,
        r: 0.0021,
        speed: 0.00017,
        phase: 5.1,
        hue: PEER_HUES[5]!,
      },
      {
        lat: DEFAULT_CENTER[0] + 0.007,
        lng: DEFAULT_CENTER[1] + 0.013,
        r: 0.0015,
        speed: 0.00023,
        phase: 0.9,
        hue: PEER_HUES[6]!,
      },
    ];

    const markers = specs.map((s) =>
      L.circleMarker([s.lat, s.lng], {
        radius: 6,
        color: `oklch(72% 0.12 ${s.hue})`,
        fillColor: `oklch(72% 0.12 ${s.hue})`,
        fillOpacity: 0.85,
        weight: 2,
        opacity: 0.9,
        interactive: false,
      }).addTo(map),
    );

    if (getPrefersReducedMotion()) {
      return () => markers.forEach((m) => m.remove());
    }

    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const dt = now - t0;
      specs.forEach((s, i) => {
        const angle = s.phase + dt * s.speed;
        markers[i]!.setLatLng([
          s.lat + Math.sin(angle) * s.r,
          s.lng + Math.cos(angle) * s.r * 1.15,
        ]);
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      markers.forEach((m) => m.remove());
    };
  }, [map]);

  return null;
}

export function PreviewMap({ theme = 'dark' }: { theme?: ThemeMode }) {
  return (
    <div
      className={`fixed inset-0 h-[100dvh] w-screen ${theme === 'dark' ? 'signal-map-dark' : 'signal-map-light'}`}
      data-testid="preview-map-container"
    >
      <MapContainer
        center={[DEFAULT_CENTER[0], DEFAULT_CENTER[1]]}
        zoom={DEFAULT_ZOOM}
        zoomControl={false}
        className="h-full w-full"
        attributionControl={true}
      >
        <TileLayer
          key={theme}
          url={theme === 'dark' ? CARTO_TILES.dark : CARTO_TILES.light}
          attribution={CARTO_ATTRIBUTION}
          subdomains="abcd"
          maxZoom={20}
        />
        <LoginPreviewDots />
      </MapContainer>
    </div>
  );
}
