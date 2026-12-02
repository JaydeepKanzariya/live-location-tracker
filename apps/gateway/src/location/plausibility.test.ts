import { haversineMeters } from '@llt/contracts';
import { describe, expect, it } from 'vitest';
import { isPlausibleMove } from './plausibility.js';

const T0 = 1_800_000_000_000;

describe('isPlausibleMove', () => {
  it('accepts the first update when no previous position exists', () => {
    expect(isPlausibleMove(null, { lat: 23.0225, lng: 72.5714, receivedAt: T0 }, 300)).toBe(true);
  });

  it('accepts movement right at the 300 m/s speed limit and rejects movement just over it', () => {
    const start = { lat: 0, lng: 0, receivedAt: T0 };
    // 1 degree of latitude at the equator is ~111,195.08 m.
    // Pick deltaLat so haversineMeters(start, atLimit) === 3,000 m over 10 s (300 m/s).
    const metersPerDeg = haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 });
    const exactDeg = 3_000 / metersPerDeg;

    const exactDist = haversineMeters(start, { lat: exactDeg, lng: 0 });
    // Adjust slightly downward by 1 mm so floating-point rounding stays <= 300.0 m/s
    const atLimitLat = exactDeg * (2_999.999 / exactDist);
    const overLimitLat = exactDeg * (3_005 / exactDist);

    expect(isPlausibleMove(start, { lat: atLimitLat, lng: 0, receivedAt: T0 + 10_000 }, 300)).toBe(
      true,
    );
    expect(
      isPlausibleMove(start, { lat: overLimitLat, lng: 0, receivedAt: T0 + 10_000 }, 300),
    ).toBe(false);
  });

  it('rejects a city-to-city teleport (Ahmedabad -> Mumbai in 3 s)', () => {
    const ahmedabad = { lat: 23.0225, lng: 72.5714, receivedAt: T0 };
    const mumbai = { lat: 19.076, lng: 72.8777, receivedAt: T0 + 3_000 };
    expect(isPlausibleMove(ahmedabad, mumbai, 300)).toBe(false);
  });

  it('does not divide by zero when two packets arrive in the same millisecond', () => {
    const p1 = { lat: 23.0225, lng: 72.5714, receivedAt: T0 };
    const jitter = { lat: 23.02255, lng: 72.5714, receivedAt: T0 }; // ~5.5 m
    const jump = { lat: 23.03, lng: 72.5714, receivedAt: T0 }; // ~834 m
    expect(isPlausibleMove(p1, jitter, 300)).toBe(true);
    expect(isPlausibleMove(p1, jump, 300)).toBe(false);
  });
});
