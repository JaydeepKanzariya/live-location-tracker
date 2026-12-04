import type { SessionUser } from '@llt/contracts';
import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import { toast } from 'sonner';
import Supercluster from 'supercluster';
import type { FollowCameraController } from '../../lib/follow-camera.js';
import {
  formatAccuracy,
  formatCoordinates,
  formatFreshness,
  formatSpeedKmh,
  initialsFromName,
  nextContinuousHeading,
  peerRingColor,
} from '../../lib/geo.js';
import { getPrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.js';
import {
  usePresenceStore,
  type PeerState,
  type SelfLocalFix,
} from '../../store/usePresenceStore.js';
import { useUiStore, type ThemeMode } from '../../store/useUiStore.js';

interface GlideMarker extends L.Marker {
  _signalRaf?: number;
}

/**
 * Smoothly glides a Leaflet marker from its current LatLng to `to` via rAF
 * (ease-out cubic), cancelling any in-flight glide. Never uses CSS transition on
 * `.leaflet-marker-icon` (DESIGN.md §7). Jumps immediately on prefers-reduced-motion.
 */
function glideMarker(marker: GlideMarker, to: [number, number], durationMs: number): void {
  if (marker._signalRaf !== undefined) {
    cancelAnimationFrame(marker._signalRaf);
    marker._signalRaf = undefined;
  }

  if (getPrefersReducedMotion() || durationMs <= 0) {
    marker.setLatLng(to);
    return;
  }

  const from = marker.getLatLng();
  if (Math.abs(from.lat - to[0]) < 1e-7 && Math.abs(from.lng - to[1]) < 1e-7) {
    marker.setLatLng(to);
    return;
  }

  const t0 = performance.now();
  const step = (now: number) => {
    const t = Math.min((now - t0) / durationMs, 1);
    const e = 1 - Math.pow(1 - t, 3); // ease-out cubic
    marker.setLatLng([from.lat + (to[0] - from.lat) * e, from.lng + (to[1] - from.lng) * e]);
    if (t < 1) {
      marker._signalRaf = requestAnimationFrame(step);
    } else {
      marker._signalRaf = undefined;
    }
  };
  marker._signalRaf = requestAnimationFrame(step);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function headingConeSvg(color: string, continuousDeg: number): string {
  return `<div class="signal-heading-cone" style="transform: rotate(${continuousDeg}deg)" aria-hidden="true">
    <svg viewBox="0 0 56 56" width="56" height="56" fill="none">
      <path d="M28 4 L36 22 A14 14 0 0 0 20 22 Z" fill="${color}" fill-opacity="0.34" />
    </svg>
  </div>`;
}

function buildSelfIcon(
  initials: string,
  headingDeg: number | null,
  lat: number,
  lng: number,
): L.DivIcon {
  const cone = headingDeg !== null ? headingConeSvg('var(--accent)', headingDeg) : '';
  return L.divIcon({
    className: 'signal-marker-wrapper',
    iconSize: [44, 44],
    iconAnchor: [22, 22],
    html: `<div class="signal-marker-root" data-marker-user="self" data-lat="${lat.toFixed(6)}" data-lng="${lng.toFixed(6)}" role="img" aria-label="Your live location">
      ${cone}
      <span class="signal-radar-ring" aria-hidden="true"></span>
      <span class="signal-radar-ring signal-radar-ring-2" aria-hidden="true"></span>
      <div class="signal-marker-self">${escapeHtml(initials)}</div>
    </div>`,
  });
}

function buildPeerIcon(params: {
  userId: string;
  displayName: string;
  initials: string;
  color: string;
  isStale: boolean;
  isSelected: boolean;
  headingDeg: number | null;
  lat: number;
  lng: number;
}): L.DivIcon {
  const cone =
    params.headingDeg !== null && !params.isStale
      ? headingConeSvg(params.color, params.headingDeg)
      : '';
  const staleClass = params.isStale ? ' signal-marker-stale' : '';
  const selectedClass = params.isSelected ? ' is-selected' : '';
  const idleChip = params.isStale ? '<span class="signal-idle-chip">Idle</span>' : '';

  return L.divIcon({
    className: 'signal-marker-wrapper',
    iconSize: [40, 40],
    iconAnchor: [20, 20],
    html: `<div class="signal-marker-root${staleClass}${selectedClass}" style="--peer-color:${params.color}" data-marker-user="${escapeHtml(params.userId)}" data-peer-name="${escapeHtml(params.displayName)}" data-lat="${params.lat.toFixed(6)}" data-lng="${params.lng.toFixed(6)}" data-stale="${params.isStale ? 'true' : 'false'}" role="img" aria-label="${escapeHtml(params.displayName)}${params.isStale ? ' (Idle)' : ''}">
      ${cone}
      <span class="signal-peer-label">${escapeHtml(params.displayName)}</span>
      <div class="signal-marker-peer">${escapeHtml(params.initials)}</div>
      ${idleChip}
    </div>`,
  });
}

function buildClusterIcon(count: number): L.DivIcon {
  return L.divIcon({
    className: 'signal-marker-wrapper',
    iconSize: [38, 38],
    iconAnchor: [19, 19],
    html: `<div class="signal-cluster-bubble" data-cluster-count="${count}" aria-label="${count} clustered users">${count}</div>`,
  });
}

function buildPopupElement(params: {
  title: string;
  subtitle: string;
  lat: number;
  lng: number;
  speedMps: number | null;
  accuracyM: number | null;
  freshnessMs: number;
}): HTMLElement {
  const root = document.createElement('div');
  root.style.padding = '12px 14px';
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '8px';

  const speed = formatSpeedKmh(params.speedMps);
  const accuracy = formatAccuracy(params.accuracyM);
  const coords = formatCoordinates(params.lat, params.lng);
  const freshness = formatFreshness(params.freshnessMs, Date.now());

  const accBg =
    accuracy?.level === 'good'
      ? 'var(--surface-2)'
      : 'color-mix(in srgb, var(--warn) 18%, var(--surface-2))';
  const accColor = accuracy?.level === 'good' ? 'var(--text-muted)' : 'var(--warn)';

  root.innerHTML = `
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding-right:16px">
      <strong style="font-size:13px;font-weight:600;color:var(--text)">${escapeHtml(params.title)}</strong>
      <span class="font-mono-tabular" style="font-size:11px;color:var(--text-muted)">${escapeHtml(freshness)}</span>
    </div>
    <div style="font-size:11px;color:var(--text-muted)">${escapeHtml(params.subtitle)}</div>
    <div style="display:flex;flex-wrap:wrap;gap:6px">
      ${speed ? `<span class="font-mono-tabular" style="font-size:11px;padding:2px 8px;border-radius:9999px;background:var(--surface-2);border:1px solid var(--border);color:var(--text)">${escapeHtml(speed)}</span>` : ''}
      ${accuracy ? `<span class="font-mono-tabular" style="font-size:11px;padding:2px 8px;border-radius:9999px;background:${accBg};border:1px solid var(--border);color:${accColor}">${escapeHtml(accuracy.label)}</span>` : ''}
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;border-top:1px solid var(--border)">
      <span class="font-mono-tabular" style="font-size:11px;color:var(--text)">${escapeHtml(coords)}</span>
      <button type="button" data-copy-coords style="cursor:pointer;font-size:11px;font-weight:500;padding:3px 8px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border);color:var(--text)">Copy</button>
    </div>
  `;

  const copyBtn = root.querySelector<HTMLButtonElement>('[data-copy-coords]');
  copyBtn?.addEventListener('click', () => {
    void navigator.clipboard?.writeText(coords).then(
      () => toast.success('Coordinates copied'),
      () => toast.error('Could not copy coordinates'),
    );
  });

  return root;
}

interface PeerMarkerRecord {
  marker: GlideMarker;
  iconKey: string;
  continuousHeading: number | null;
}

export interface MarkerLayerProps {
  user: SessionUser;
  cameraRef: React.RefObject<FollowCameraController>;
}

/**
 * Imperative Leaflet marker & trail renderer driven directly by Zustand subscriptions.
 * Keeps React out of high-frequency marker updates so 100s of updates/s stay silky at 60 fps.
 */
export function MarkerLayer({ user, cameraRef }: MarkerLayerProps) {
  const map = useMap();
  const peerRecordsRef = useRef<Map<string, PeerMarkerRecord>>(new Map());
  const clusterMarkersRef = useRef<L.Marker[]>([]);
  const trailLayerRef = useRef<L.LayerGroup | null>(null);
  const selfMarkerRef = useRef<GlideMarker | null>(null);
  const selfAccuracyCircleRef = useRef<L.Circle | null>(null);
  const selfHeadingRef = useRef<number | null>(null);
  const selfIconKeyRef = useRef<string>('');

  useEffect(() => {
    const trailLayer = L.layerGroup().addTo(map);
    trailLayerRef.current = trailLayer;

    const clearClusters = () => {
      for (const m of clusterMarkersRef.current) {
        m.remove();
      }
      clusterMarkersRef.current = [];
    };

    const removePeerRecord = (userId: string) => {
      const rec = peerRecordsRef.current.get(userId);
      if (!rec) return;
      if (rec.marker._signalRaf !== undefined) {
        cancelAnimationFrame(rec.marker._signalRaf);
      }
      rec.marker.remove();
      peerRecordsRef.current.delete(userId);
    };

    const syncSelf = (selfLocal: SelfLocalFix | null, sendIntervalMs: number) => {
      if (!selfLocal) {
        if (selfMarkerRef.current) {
          if (selfMarkerRef.current._signalRaf !== undefined) {
            cancelAnimationFrame(selfMarkerRef.current._signalRaf);
          }
          selfMarkerRef.current.remove();
          selfMarkerRef.current = null;
          selfIconKeyRef.current = '';
        }
        if (selfAccuracyCircleRef.current) {
          selfAccuracyCircleRef.current.remove();
          selfAccuracyCircleRef.current = null;
        }
        selfHeadingRef.current = null;
        return;
      }

      const initials = initialsFromName(user.displayName);
      const nextHeading =
        selfLocal.headingDeg !== null
          ? nextContinuousHeading(selfHeadingRef.current, selfLocal.headingDeg)
          : null;
      selfHeadingRef.current = nextHeading;

      const iconKey = `${initials}|${nextHeading === null ? 'none' : Math.round(nextHeading)}`;
      const glideMs = Math.min(sendIntervalMs, 1_500);

      if (!selfMarkerRef.current) {
        const marker: GlideMarker = L.marker([selfLocal.lat, selfLocal.lng], {
          icon: buildSelfIcon(initials, nextHeading, selfLocal.lat, selfLocal.lng),
          zIndexOffset: 1_000,
          keyboard: true,
        }).addTo(map);
        marker.on('click', () => {
          const latest = usePresenceStore.getState().selfLocal;
          if (!latest) return;
          marker
            .bindPopup(
              buildPopupElement({
                title: `${user.displayName} (You)`,
                subtitle: latest.source === 'simulated' ? 'Simulated route' : 'Live GPS',
                lat: latest.lat,
                lng: latest.lng,
                speedMps: latest.speedMps,
                accuracyM: latest.accuracyM,
                freshnessMs: latest.occurredAt,
              }),
            )
            .openPopup();
        });
        selfMarkerRef.current = marker;
        selfIconKeyRef.current = iconKey;
      } else {
        glideMarker(selfMarkerRef.current, [selfLocal.lat, selfLocal.lng], glideMs);
        const rootEl = selfMarkerRef.current
          .getElement()
          ?.querySelector<HTMLElement>('[data-marker-user="self"]');
        if (rootEl) {
          rootEl.dataset['lat'] = selfLocal.lat.toFixed(6);
          rootEl.dataset['lng'] = selfLocal.lng.toFixed(6);
        }
        if (selfIconKeyRef.current !== iconKey) {
          // Rotate existing cone smoothly without recreating DOM when only heading changed
          const coneEl = selfMarkerRef.current
            .getElement()
            ?.querySelector<HTMLElement>('.signal-heading-cone');
          if (coneEl && nextHeading !== null) {
            coneEl.style.transform = `rotate(${nextHeading}deg)`;
          } else {
            selfMarkerRef.current.setIcon(
              buildSelfIcon(initials, nextHeading, selfLocal.lat, selfLocal.lng),
            );
          }
          selfIconKeyRef.current = iconKey;
        }
      }

      if (selfLocal.accuracyM !== null && selfLocal.accuracyM > 0) {
        if (!selfAccuracyCircleRef.current) {
          selfAccuracyCircleRef.current = L.circle([selfLocal.lat, selfLocal.lng], {
            radius: selfLocal.accuracyM,
            color: 'var(--accent)',
            fillColor: 'var(--accent)',
            fillOpacity: 0.1,
            weight: 1,
            opacity: 0.35,
            interactive: false,
          }).addTo(map);
        } else {
          selfAccuracyCircleRef.current.setLatLng([selfLocal.lat, selfLocal.lng]);
          selfAccuracyCircleRef.current.setRadius(selfLocal.accuracyM);
        }
      } else if (selfAccuracyCircleRef.current) {
        selfAccuracyCircleRef.current.remove();
        selfAccuracyCircleRef.current = null;
      }
    };

    const syncPeers = (
      peers: Record<string, PeerState>,
      theme: ThemeMode,
      selectedUserId: string | null,
      sendIntervalMs: number,
    ) => {
      const otherPeers = Object.values(peers).filter((p) => p.entry.userId !== user.sub);
      const zoom = Math.round(map.getZoom());
      const bounds = map.getBounds();
      const bbox: [number, number, number, number] = [
        bounds.getWest() - 1,
        bounds.getSouth() - 1,
        bounds.getEast() + 1,
        bounds.getNorth() + 1,
      ];

      clearClusters();
      trailLayer.clearLayers();

      const visibleIndividualIds = new Set<string>();
      const glideMs = Math.min(sendIntervalMs, 1_500);

      // Cluster peers when zoomed out (zoom <= 12) and at least 2 peers exist
      if (otherPeers.length >= 2 && zoom <= 12) {
        const index = new Supercluster<{ userId: string }>({
          radius: 48,
          maxZoom: 12,
        });
        index.load(
          otherPeers.map((p) => ({
            type: 'Feature' as const,
            geometry: {
              type: 'Point' as const,
              coordinates: [p.entry.lng, p.entry.lat],
            },
            properties: { userId: p.entry.userId },
          })),
        );

        const clusters = index.getClusters(bbox, zoom);
        for (const feature of clusters) {
          const [lng, lat] = feature.geometry.coordinates as [number, number];
          const props = feature.properties as
            | { cluster: true; cluster_id: number; point_count: number }
            | { cluster?: false; userId: string };

          if ('cluster' in props && props.cluster) {
            const clusterMarker = L.marker([lat, lng], {
              icon: buildClusterIcon(props.point_count),
              zIndexOffset: 200,
            }).addTo(map);
            const clusterId = props.cluster_id;
            clusterMarker.on('click', () => {
              const expansionZoom = Math.min(index.getClusterExpansionZoom(clusterId), 16);
              cameraRef.current.flyToPeer(lat, lng, expansionZoom);
            });
            clusterMarkersRef.current.push(clusterMarker);
          } else if ('userId' in props) {
            visibleIndividualIds.add(props.userId);
          }
        }
      } else {
        for (const p of otherPeers) {
          visibleIndividualIds.add(p.entry.userId);
        }
      }

      // Remove peer markers that went offline or got absorbed into a cluster
      for (const existingId of [...peerRecordsRef.current.keys()]) {
        if (!visibleIndividualIds.has(existingId)) {
          removePeerRecord(existingId);
        }
      }

      // Upsert visible individual peers & their fading 30-pt trails
      for (const peer of otherPeers) {
        const { entry, isStale, trail } = peer;
        if (!visibleIndividualIds.has(entry.userId)) continue;

        const color = peerRingColor(entry.userId, theme);
        const initials = initialsFromName(entry.displayName);
        const isSelected = selectedUserId === entry.userId;

        const existing = peerRecordsRef.current.get(entry.userId);
        const continuousHeading =
          entry.headingDeg !== null
            ? nextContinuousHeading(existing?.continuousHeading ?? null, entry.headingDeg)
            : null;
        // Memoized icon key depends strictly on identity + visual state (NEVER lat/lng!)
        const iconKey = `${entry.userId}|${entry.displayName}|${theme}|${isStale}|${isSelected}|${continuousHeading === null ? 'none' : 'cone'}`;

        if (!existing) {
          const marker: GlideMarker = L.marker([entry.lat, entry.lng], {
            icon: buildPeerIcon({
              userId: entry.userId,
              displayName: entry.displayName,
              initials,
              color,
              isStale,
              isSelected,
              headingDeg: continuousHeading,
              lat: entry.lat,
              lng: entry.lng,
            }),
            zIndexOffset: isSelected ? 500 : 100,
            keyboard: true,
          }).addTo(map);

          marker.on('click', () => {
            useUiStore.getState().setSelectedUserId(entry.userId);
            const latest = usePresenceStore.getState().peers[entry.userId];
            if (!latest) return;
            marker
              .bindPopup(
                buildPopupElement({
                  title: latest.entry.displayName,
                  subtitle: latest.isStale
                    ? 'Idle · awaiting heartbeat'
                    : latest.entry.source === 'simulated'
                      ? 'Simulated · Kafka live'
                      : 'Live via Kafka',
                  lat: latest.entry.lat,
                  lng: latest.entry.lng,
                  speedMps: latest.entry.speedMps,
                  accuracyM: latest.entry.accuracyM,
                  freshnessMs: latest.localArrivedAt,
                }),
              )
              .openPopup();
          });

          peerRecordsRef.current.set(entry.userId, {
            marker,
            iconKey,
            continuousHeading,
          });
        } else {
          glideMarker(existing.marker, [entry.lat, entry.lng], glideMs);
          existing.continuousHeading = continuousHeading;
          const rootEl = existing.marker
            .getElement()
            ?.querySelector<HTMLElement>('[data-marker-user]');
          if (rootEl) {
            rootEl.dataset['lat'] = entry.lat.toFixed(6);
            rootEl.dataset['lng'] = entry.lng.toFixed(6);
            rootEl.dataset['stale'] = isStale ? 'true' : 'false';
          }
          if (existing.iconKey !== iconKey) {
            existing.marker.setIcon(
              buildPeerIcon({
                userId: entry.userId,
                displayName: entry.displayName,
                initials,
                color,
                isStale,
                isSelected,
                headingDeg: continuousHeading,
                lat: entry.lat,
                lng: entry.lng,
              }),
            );
            existing.marker.setZIndexOffset(isSelected ? 500 : 100);
            existing.iconKey = iconKey;
          } else if (continuousHeading !== null) {
            const coneEl = existing.marker
              .getElement()
              ?.querySelector<HTMLElement>('.signal-heading-cone');
            if (coneEl) {
              coneEl.style.transform = `rotate(${continuousHeading}deg)`;
            }
          }
        }

        // Fading live trail (last 30 points, 60% opacity at head -> 0% at tail)
        if (trail.length >= 2) {
          const totalSegments = trail.length - 1;
          for (let i = 0; i < totalSegments; i++) {
            const from = trail[i]!;
            const to = trail[i + 1]!;
            const frac = (i + 1) / totalSegments;
            L.polyline(
              [
                [from.lat, from.lng],
                [to.lat, to.lng],
              ],
              {
                color,
                weight: 2,
                opacity: (isStale ? 0.25 : 0.6) * frac,
                interactive: false,
              },
            ).addTo(trailLayer);
          }
        }
      }
    };

    const syncAll = () => {
      const pState = usePresenceStore.getState();
      const uiState = useUiStore.getState();
      syncSelf(pState.selfLocal, pState.settings.sendIntervalMs);
      syncPeers(
        pState.peers,
        uiState.theme,
        uiState.selectedUserId,
        pState.settings.sendIntervalMs,
      );
    };

    syncAll();

    const unsubPresence = usePresenceStore.subscribe(syncAll);
    const unsubUi = useUiStore.subscribe(syncAll);
    map.on('zoomend', syncAll);
    map.on('moveend', syncAll);

    return () => {
      unsubPresence();
      unsubUi();
      map.off('zoomend', syncAll);
      map.off('moveend', syncAll);
      clearClusters();
      for (const id of [...peerRecordsRef.current.keys()]) {
        removePeerRecord(id);
      }
      if (selfMarkerRef.current) {
        if (selfMarkerRef.current._signalRaf !== undefined) {
          cancelAnimationFrame(selfMarkerRef.current._signalRaf);
        }
        selfMarkerRef.current.remove();
        selfMarkerRef.current = null;
      }
      if (selfAccuracyCircleRef.current) {
        selfAccuracyCircleRef.current.remove();
        selfAccuracyCircleRef.current = null;
      }
      trailLayer.remove();
    };
  }, [map, user.displayName, user.sub, cameraRef]);

  return null;
}
