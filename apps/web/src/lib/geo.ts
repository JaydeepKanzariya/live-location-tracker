/**
 * Pure geographic, visual-identity, and telemetry formatting helpers.
 * Zero side effects — directly unit-tested.
 */

export const DEFAULT_CENTER: readonly [number, number] = [23.0225, 72.5714]; // Ahmedabad
export const DEFAULT_ZOOM = 14;

/**
 * 7 desaturated hues from DESIGN.md. Orange (~30–45 deg) is reserved exclusively
 * for "you" and the primary action and must never appear on a peer.
 */
export const PEER_HUES = [95, 140, 180, 220, 260, 300, 340] as const;

export function peerHueFromId(userId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % PEER_HUES.length;
  return PEER_HUES[idx]!;
}

export function peerRingColor(userId: string, theme: 'dark' | 'light'): string {
  const hue = peerHueFromId(userId);
  return theme === 'dark' ? `oklch(72% 0.12 ${hue})` : `oklch(55% 0.13 ${hue})`;
}

export function initialsFromName(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

export function shortUserId(sub: string): string {
  return sub.length <= 8 ? sub : sub.slice(0, 8);
}

/**
 * Normalizes an angle to [0, 360).
 */
export function normalizeAngle(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

/**
 * Signed shortest angular delta in (-180, 180] from `fromDeg` to `toDeg`.
 * Example: 350 -> 10 returns +20 (not -340); 10 -> 350 returns -20 (not +340).
 */
export function shortestAngleDelta(fromDeg: number, toDeg: number): number {
  const diff = ((toDeg - fromDeg + 540) % 360) - 180;
  return diff === -180 ? 180 : diff;
}

/**
 * Advances a continuous rotation angle (used in CSS `transform: rotate(...)`)
 * by the shortest path toward `targetDeg` so heading cones never spin the long way
 * around across 0/360.
 */
export function nextContinuousHeading(currentDeg: number | null, targetDeg: number): number {
  const normalizedTarget = normalizeAngle(targetDeg);
  if (currentDeg === null || !Number.isFinite(currentDeg)) {
    return normalizedTarget;
  }
  return currentDeg + shortestAngleDelta(normalizeAngle(currentDeg), normalizedTarget);
}

/**
 * Speed in km/h (rounded). Returns null when speed is null or below 1 km/h (DESIGN.md §6.1).
 */
export function formatSpeedKmh(speedMps: number | null): string | null {
  if (speedMps === null || !Number.isFinite(speedMps)) return null;
  const kmh = speedMps * 3.6;
  if (kmh < 1) return null;
  return `${Math.round(kmh)} km/h`;
}

export interface AccuracyBadge {
  label: string;
  level: 'good' | 'warn' | 'approximate';
}

export function formatAccuracy(accuracyM: number | null): AccuracyBadge | null {
  if (accuracyM === null || !Number.isFinite(accuracyM)) return null;
  const rounded = Math.max(1, Math.round(accuracyM));
  if (accuracyM > 200) {
    return { label: `±${rounded} m Approximate`, level: 'approximate' };
  }
  if (accuracyM > 50) {
    return { label: `±${rounded} m GPS`, level: 'warn' };
  }
  return { label: `±${rounded} m GPS`, level: 'good' };
}

export function formatFreshness(timestampMs: number, nowMs: number): string {
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (deltaSec < 1) return 'just now';
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const mins = Math.floor(deltaSec / 60);
  const secs = deltaSec % 60;
  return secs > 0 ? `${mins}m ${secs}s ago` : `${mins}m ago`;
}

export function formatCoordinates(lat: number, lng: number): string {
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/**
 * Computes initial bearing in degrees [0, 360) from point A to point B.
 * Used by the optional dev route simulator to emit realistic heading values.
 */
export function bearingDegrees(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const dLng = toRad(to.lng - from.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return normalizeAngle((Math.atan2(y, x) * 180) / Math.PI);
}
