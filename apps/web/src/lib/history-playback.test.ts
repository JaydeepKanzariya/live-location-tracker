import { describe, expect, it } from 'vitest';
import type { HistoryFeature } from '../api/history.js';
import {
  buildPlaybackTimeline,
  COMPRESSED_GAP_PLAYBACK_MS,
  formatDurationCompact,
  formatPlaybackTime,
  IDLE_GAP_THRESHOLD_MS,
  samplePlaybackTimeline,
  stepPlaybackPoint,
  trailSpansMultipleDays,
} from './history-playback.js';

function makeHistory(points: Array<{ lat: number; lng: number; iso: string }>): HistoryFeature {
  return {
    type: 'Feature',
    geometry:
      points.length >= 2
        ? {
            type: 'LineString',
            coordinates: points.map((p) => [p.lng, p.lat]),
          }
        : null,
    properties: {
      userId: 'alice-sub',
      from: points[0]?.iso ?? '2026-12-09T00:00:00.000Z',
      to: points[points.length - 1]?.iso ?? '2026-12-09T00:00:00.000Z',
      count: points.length,
      timestamps: points.map((p) => p.iso),
    },
  };
}

describe('[F10][C-playback] history-playback pure functions', () => {
  it('[F10][C-playback] returns null for 0 or 1 points and handles exactly 2 points', () => {
    expect(buildPlaybackTimeline(undefined)).toBeNull();
    expect(buildPlaybackTimeline(makeHistory([]))).toBeNull();
    expect(
      buildPlaybackTimeline(
        makeHistory([{ lat: 23.0225, lng: 72.5714, iso: '2026-12-09T10:00:00.000Z' }]),
      ),
    ).toBeNull();

    const twoPt = buildPlaybackTimeline(
      makeHistory([
        { lat: 23.0225, lng: 72.5714, iso: '2026-12-09T10:00:00.000Z' },
        { lat: 23.0235, lng: 72.5724, iso: '2026-12-09T10:00:30.000Z' },
      ]),
    );
    expect(twoPt).not.toBeNull();
    expect(twoPt!.points).toHaveLength(2);
    expect(twoPt!.totalPlaybackMs).toBe(30_000);
    expect(twoPt!.compressedGaps).toHaveLength(0);

    const mid = samplePlaybackTimeline(twoPt!, 15_000);
    expect(mid.lat).toBeCloseTo(23.023, 6);
    expect(mid.lng).toBeCloseTo(72.5719, 6);
    expect(mid.timeMs).toBe(Date.parse('2026-12-09T10:00:15.000Z'));
    expect(mid.inCompressedGap).toBe(false);
    expect(mid.travelledLatLngs).toEqual([
      [23.0225, 72.5714],
      [23.023, 72.5719],
    ]);
    expect(mid.remainingLatLngs).toEqual([
      [23.023, 72.5719],
      [23.0235, 72.5724],
    ]);
  });

  it('[F10][C-playback] compresses idle gaps longer than 2 minutes and exposes them honestly on the timeline', () => {
    const timeline = buildPlaybackTimeline(
      makeHistory([
        { lat: 23.02, lng: 72.57, iso: '2026-12-09T10:00:00.000Z' },
        { lat: 23.021, lng: 72.571, iso: '2026-12-09T10:00:30.000Z' }, // 30 s normal
        { lat: 23.022, lng: 72.572, iso: '2026-12-09T10:20:30.000Z' }, // 20 min idle gap (> 2 min)
        { lat: 23.023, lng: 72.573, iso: '2026-12-09T10:21:00.000Z' }, // 30 s normal
      ]),
    );

    expect(timeline).not.toBeNull();
    expect(IDLE_GAP_THRESHOLD_MS).toBe(120_000);
    expect(timeline!.compressedGaps).toHaveLength(1);
    expect(timeline!.compressedGaps[0]?.realDurationMs).toBe(20 * 60_000);
    expect(timeline!.compressedGaps[0]?.playbackDurationMs).toBe(COMPRESSED_GAP_PLAYBACK_MS);
    expect(timeline!.totalPlaybackMs).toBe(30_000 + COMPRESSED_GAP_PLAYBACK_MS + 30_000);
    expect(timeline!.totalRealMs).toBe(21 * 60_000);

    // Midpoint of the compressed gap (30_000 + 1_000 ms) interpolates real timestamp 10 min in
    const gapMid = samplePlaybackTimeline(timeline!, 31_000);
    expect(gapMid.inCompressedGap).toBe(true);
    expect(gapMid.compressedGapRealMs).toBe(20 * 60_000);
    expect(gapMid.timeMs).toBe(Date.parse('2026-12-09T10:10:30.000Z'));

    // Slider track fractions for the compressed gap are well-formed inside (0, 1)
    const gapSeg = timeline!.compressedGaps[0]!;
    expect(gapSeg.startFraction).toBeCloseTo(30_000 / 62_000, 5);
    expect(gapSeg.endFraction).toBeCloseTo(32_000 / 62_000, 5);
  });

  it('[F10][C-playback] steps point-by-point cleanly and formats compact durations', () => {
    const timeline = buildPlaybackTimeline(
      makeHistory([
        { lat: 23.02, lng: 72.57, iso: '2026-12-09T10:00:00.000Z' },
        { lat: 23.021, lng: 72.571, iso: '2026-12-09T10:00:10.000Z' },
        { lat: 23.022, lng: 72.572, iso: '2026-12-09T10:00:25.000Z' },
      ]),
    )!;

    expect(stepPlaybackPoint(timeline, 0, 1)).toBe(10_000);
    expect(stepPlaybackPoint(timeline, 10_000, 1)).toBe(25_000);
    expect(stepPlaybackPoint(timeline, 25_000, 1)).toBe(25_000);
    expect(stepPlaybackPoint(timeline, 25_000, -1)).toBe(10_000);
    expect(stepPlaybackPoint(timeline, 10_000, -1)).toBe(0);
    expect(stepPlaybackPoint(timeline, 0, -1)).toBe(0);

    expect(formatDurationCompact(45_000)).toBe('45s');
    expect(formatDurationCompact(14 * 60_000)).toBe('14m');
    expect(formatDurationCompact(80 * 60_000)).toBe('1h 20m');
  });

  it('[F10][C-playback] keeps single-day trails time-only and shows date + time on multi-day trails', () => {
    // Use local-time Dates so the test is deterministic in every timezone
    const day1Morning = new Date(2026, 11, 7, 9, 15, 5);
    const day1Afternoon = new Date(2026, 11, 7, 14, 32, 5);
    const day3Afternoon = new Date(2026, 11, 9, 16, 45, 30);

    const singleDay = buildPlaybackTimeline(
      makeHistory([
        { lat: 23.02, lng: 72.57, iso: day1Morning.toISOString() },
        { lat: 23.021, lng: 72.571, iso: day1Afternoon.toISOString() },
      ]),
    )!;

    expect(singleDay.spansMultipleDays).toBe(false);
    expect(trailSpansMultipleDays(day1Morning.getTime(), day1Afternoon.getTime())).toBe(false);

    const singleLabel = formatPlaybackTime(day1Afternoon.getTime(), singleDay.spansMultipleDays);
    // Time-only: hh:mm:ss without a month or day prefix
    expect(singleLabel).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(singleLabel).toBe('14:32:05');

    const multiDay = buildPlaybackTimeline(
      makeHistory([
        { lat: 23.02, lng: 72.57, iso: day1Afternoon.toISOString() },
        { lat: 23.025, lng: 72.575, iso: day3Afternoon.toISOString() },
      ]),
    )!;

    expect(multiDay.spansMultipleDays).toBe(true);
    expect(trailSpansMultipleDays(day1Afternoon.getTime(), day3Afternoon.getTime())).toBe(true);

    const multiStartLabel = formatPlaybackTime(multiDay.startTimeMs, multiDay.spansMultipleDays);
    const multiEndLabel = formatPlaybackTime(multiDay.endTimeMs, multiDay.spansMultipleDays);
    // Includes both the calendar day and hh:mm:ss time (e.g. "Dec 7, 14:32:05")
    expect(multiStartLabel).toContain('7');
    expect(multiStartLabel).toContain('14:32:05');
    expect(multiStartLabel).not.toBe(singleLabel);
    expect(multiEndLabel).toContain('9');
    expect(multiEndLabel).toContain('16:45:30');
  });
});
