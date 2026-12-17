import type { ThemeMode } from '../store/useUiStore.js';

export interface RuntimeConfig {
  readonly arcgisApiKey?: string;
}

declare global {
  interface Window {
    __LLT_CONFIG__?: RuntimeConfig;
  }
}

export const ARCGIS_STATIC_BASE_URL =
  'https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1';

export const ARCGIS_STATIC_ATTRIBUTION =
  'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a> &mdash; Esri, TomTom, Garmin, FAO, NOAA, USGS, &copy; OpenStreetMap contributors';

export const LEGACY_BASEMAP_TILES = {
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

export const LEGACY_BASEMAP_ATTRIBUTION =
  'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, OpenStreetMap';

export interface ArcgisStaticBasemapSpec {
  readonly kind: 'arcgis-static';
  readonly url: string;
  readonly attribution: string;
  readonly tileSize: 512;
  readonly zoomOffset: -1;
  readonly minZoom: 1;
  readonly maxNativeZoom: 22;
  readonly maxZoom: 20;
}

export interface LegacyEsriBasemapSpec {
  readonly kind: 'esri-legacy';
  readonly baseUrl: string;
  readonly referenceUrl: string;
  readonly attribution: string;
  readonly tileSize: 256;
  readonly zoomOffset: 0;
  readonly maxNativeZoom: 16;
  readonly maxZoom: 20;
}

export type BasemapSpec = ArcgisStaticBasemapSpec | LegacyEsriBasemapSpec;

export function resolveArcgisApiKey(
  runtimeConfig: RuntimeConfig | undefined = typeof window !== 'undefined'
    ? window.__LLT_CONFIG__
    : undefined,
  buildEnvKey: string | undefined = import.meta.env.VITE_ARCGIS_API_KEY,
): string | null {
  const raw = runtimeConfig?.arcgisApiKey || buildEnvKey || '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('REPLACE_WITH_')) {
    return null;
  }
  return trimmed;
}

export function getBasemapSpec(
  theme: ThemeMode,
  apiKey: string | null = resolveArcgisApiKey(),
): BasemapSpec {
  if (apiKey) {
    const styleName = theme === 'dark' ? 'arcgis/dark-gray' : 'arcgis/light-gray';
    return {
      kind: 'arcgis-static',
      url: `${ARCGIS_STATIC_BASE_URL}/${styleName}/static/tile/{z}/{y}/{x}?token=${encodeURIComponent(apiKey)}`,
      attribution: ARCGIS_STATIC_ATTRIBUTION,
      tileSize: 512,
      zoomOffset: -1,
      minZoom: 1,
      maxNativeZoom: 22,
      maxZoom: 20,
    };
  }

  const legacy = theme === 'dark' ? LEGACY_BASEMAP_TILES.dark : LEGACY_BASEMAP_TILES.light;
  return {
    kind: 'esri-legacy',
    baseUrl: legacy.base,
    referenceUrl: legacy.reference,
    attribution: LEGACY_BASEMAP_ATTRIBUTION,
    tileSize: 256,
    zoomOffset: 0,
    maxNativeZoom: 16,
    maxZoom: 20,
  };
}
