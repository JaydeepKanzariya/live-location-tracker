import { describe, expect, it } from 'vitest';
import {
  formatAccuracy,
  formatCoordinates,
  formatFreshness,
  formatSpeedKmh,
  initialsFromName,
  nextContinuousHeading,
  PEER_HUES,
  peerHueFromId,
  shortestAngleDelta,
} from './geo.js';

describe('geo helpers', () => {
  it('computes shortest-angle heading rotation across 0/360 boundaries', () => {
    expect(shortestAngleDelta(350, 10)).toBe(20);
    expect(shortestAngleDelta(10, 350)).toBe(-20);
    expect(shortestAngleDelta(90, 90)).toBe(0);
    expect(shortestAngleDelta(0, 180)).toBe(180);
    expect(shortestAngleDelta(180, 0)).toBe(180);

    // Continuous angle rotates smoothly forward from 350 -> 370 (visually 10 deg)
    expect(nextContinuousHeading(350, 10)).toBe(370);
    // And smoothly backward from 10 -> -10 (visually 350 deg)
    expect(nextContinuousHeading(10, 350)).toBe(-10);
    // Initial angle from null normalizes into [0, 360)
    expect(nextContinuousHeading(null, -30)).toBe(330);
  });

  it('assigns deterministic peer hues strictly from the 7 non-orange hues', () => {
    const allowed = new Set<number>(PEER_HUES);
    for (const id of ['alice', 'bob', 'carol', 'user-123', '9f8e7d6c']) {
      const hue = peerHueFromId(id);
      expect(allowed.has(hue)).toBe(true);
      expect(peerHueFromId(id)).toBe(hue);
    }
  });

  it('formats speed, accuracy, freshness, initials, and coordinates per DESIGN.md §6.1', () => {
    expect(formatSpeedKmh(null)).toBeNull();
    expect(formatSpeedKmh(0.2)).toBeNull(); // < 1 km/h hidden
    expect(formatSpeedKmh(3.9)).toBe('14 km/h');

    expect(formatAccuracy(8)).toEqual({ label: '±8 m GPS', level: 'good' });
    expect(formatAccuracy(75)).toEqual({ label: '±75 m GPS', level: 'warn' });
    expect(formatAccuracy(250)).toEqual({ label: '±250 m Approximate', level: 'approximate' });

    expect(formatFreshness(10_000, 10_400)).toBe('just now');
    expect(formatFreshness(10_000, 12_500)).toBe('2s ago');
    expect(formatFreshness(10_000, 75_000)).toBe('1m 5s ago');

    expect(initialsFromName('Alice Rider')).toBe('AR');
    expect(initialsFromName('bob')).toBe('BO');
    expect(formatCoordinates(23.0225, 72.5714)).toBe('23.02250, 72.57140');
  });
});
