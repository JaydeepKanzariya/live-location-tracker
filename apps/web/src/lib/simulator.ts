import { bearingDegrees, DEFAULT_CENTER } from './geo.js';
import type { SelfLocalFix } from '../store/usePresenceStore.js';

export interface LoopSimulatorOptions {
  /** Exact starting position for the first fix (0 m jump from last known real GPS fix). */
  startLat?: number;
  startLng?: number;
  radiusDeg?: number;
  stepRad?: number;
}

/**
 * Generates realistic walking/cycling points around a loop (~4.7 m/s = ~17 km/h),
 * well under the server's 300 m/s plausibility check, emitting real `location:update`
 * events through Socket.IO -> Kafka -> broadcaster when the user enables the Dev Simulator.
 */
export function createLoopSimulator(options?: LoopSimulatorOptions) {
  // ~180 m radius loop: 0.0016 deg lat ~ 178 m; stepping 0.08 rad every 3 s moves ~14 m (~4.7 m/s)
  const radiusDeg = options?.radiusDeg ?? 0.0016;
  const stepRad = options?.stepRad ?? 0.08;
  const startLat = options?.startLat ?? DEFAULT_CENTER[0];
  const startLng = options?.startLng ?? DEFAULT_CENTER[1];
  // Offset center west by radiusDeg * 1.08 so angle=0 begins right at (startLat, startLng)
  // with zero jump when switching from a real GPS fix.
  const centerLat = startLat;
  const centerLng = startLng - radiusDeg * 1.08;

  let angle = 0;
  let prev: { lat: number; lng: number } | null = null;

  return {
    nextFix(nowMs = Date.now()): SelfLocalFix {
      const lat = centerLat + Math.sin(angle) * radiusDeg;
      const lng = centerLng + Math.cos(angle) * radiusDeg * 1.08;
      const headingDeg = prev ? bearingDegrees(prev, { lat, lng }) : 0;
      prev = { lat, lng };
      angle = (angle + stepRad) % (Math.PI * 2);

      return {
        lat,
        lng,
        accuracyM: 8,
        headingDeg,
        speedMps: 4.5,
        occurredAt: nowMs,
        source: 'simulated',
      };
    },
  };
}
