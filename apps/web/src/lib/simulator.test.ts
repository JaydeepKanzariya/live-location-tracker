import { haversineMeters } from '@llt/contracts';
import { describe, expect, it } from 'vitest';
import { createLoopSimulator } from './simulator.js';

describe('createLoopSimulator', () => {
  it('starts at the provided last known self position with 0 m jump and stays well under 300 m/s', () => {
    const startLat = 37.7749;
    const startLng = -122.4194;
    const sim = createLoopSimulator({ startLat, startLng });

    const first = sim.nextFix(10_000);
    expect(haversineMeters({ lat: startLat, lng: startLng }, first)).toBeLessThan(0.01);
    expect(first.source).toBe('simulated');

    let prev = first;
    for (let i = 1; i <= 10; i++) {
      const next = sim.nextFix(10_000 + i * 3_000);
      const distM = haversineMeters(prev, next);
      const speedMps = distM / 3;
      expect(distM).toBeGreaterThan(3); // exceeds min movement threshold
      expect(speedMps).toBeLessThan(20); // far below 300 m/s plausibility cap
      prev = next;
    }
  });
});
