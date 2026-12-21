import { describe, expect, it } from 'vitest';
import {
  ARCGIS_STATIC_ATTRIBUTION,
  getBasemapSpec,
  LEGACY_BASEMAP_ATTRIBUTION,
  resolveArcgisApiKey,
} from './basemap.js';

describe('basemap configuration', () => {
  it('prefers runtime config key over build-time Vite env key', () => {
    expect(resolveArcgisApiKey({ arcgisApiKey: '  runtime-key-123  ' }, 'build-key-456')).toBe(
      'runtime-key-123',
    );
  });

  it('falls back to build-time Vite env key when runtime config is empty', () => {
    expect(resolveArcgisApiKey({}, '  dev-key-789  ')).toBe('dev-key-789');
  });

  it('treats blank or placeholder keys as unconfigured', () => {
    expect(resolveArcgisApiKey({ arcgisApiKey: '   ' }, '')).toBeNull();
    expect(resolveArcgisApiKey({ arcgisApiKey: 'REPLACE_WITH_ARCGIS_API_KEY' }, '')).toBeNull();
  });

  it('switches to ArcGIS Static Basemap Tiles v1 with 512px/zoomOffset -1 and attribution when key is set', () => {
    const dark = getBasemapSpec('dark', 'AAPT_test_key+1');
    expect(dark.kind).toBe('arcgis-static');
    if (dark.kind !== 'arcgis-static') throw new Error('expected arcgis-static');
    expect(dark.url).toBe(
      'https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/dark-gray/static/tile/{z}/{y}/{x}?token=AAPT_test_key%2B1',
    );
    expect(dark.tileSize).toBe(512);
    expect(dark.zoomOffset).toBe(-1);
    expect(dark.minZoom).toBe(1);
    expect(dark.attribution).toBe(ARCGIS_STATIC_ATTRIBUTION);

    const light = getBasemapSpec('light', 'AAPT_test_key');
    expect(light.kind).toBe('arcgis-static');
    if (light.kind !== 'arcgis-static') throw new Error('expected arcgis-static');
    expect(light.url).toContain('/arcgis/light-gray/static/tile/{z}/{y}/{x}?token=AAPT_test_key');
  });

  it('falls back to legacy Esri Canvas tiles when no API key is configured', () => {
    const dark = getBasemapSpec('dark', null);
    expect(dark.kind).toBe('esri-legacy');
    if (dark.kind !== 'esri-legacy') throw new Error('expected esri-legacy');
    expect(dark.baseUrl).toContain('server.arcgisonline.com');
    expect(dark.referenceUrl).toContain('World_Dark_Gray_Reference');
    expect(dark.tileSize).toBe(256);
    expect(dark.zoomOffset).toBe(0);
    expect(dark.attribution).toBe(LEGACY_BASEMAP_ATTRIBUTION);
  });
});
