import type { HistoryFeature } from '../api/history.js';

export const PLAYBACK_SPEEDS = [1, 4, 16, 64] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/** Real-time idle gaps longer than 2 minutes are compressed so playback has no long dead air. */
export const IDLE_GAP_THRESHOLD_MS = 120_000;

/** Compressed idle gaps play in 2 seconds at 1x speed (scaled by the active speed multiplier). */
export const COMPRESSED_GAP_PLAYBACK_MS = 2_000;

/** Minimum synthetic step when two recorded timestamps are identical. */
const MIN_SEGMENT_PLAYBACK_MS = 100;

export interface PlaybackPoint {
  lat: number;
  lng: number;
  timeMs: number;
  playbackMs: number;
}

export interface PlaybackSegment {
  index: number;
  startPlaybackMs: number;
  endPlaybackMs: number;
  playbackDurationMs: number;
  startTimeMs: number;
  endTimeMs: number;
  realDurationMs: number;
  compressed: boolean;
  startFraction: number;
  endFraction: number;
}

export interface PlaybackTimeline {
  points: PlaybackPoint[];
  segments: PlaybackSegment[];
  totalPlaybackMs: number;
  totalRealMs: number;
  startTimeMs: number;
  endTimeMs: number;
  spansMultipleDays: boolean;
  compressedGaps: PlaybackSegment[];
}

export interface PlaybackStateSample {
  lat: number;
  lng: number;
  timeMs: number;
  playbackMs: number;
  segmentIndex: number;
  pointIndex: number;
  segmentFraction: number;
  inCompressedGap: boolean;
  compressedGapRealMs: number | null;
}

export interface PlaybackSample extends PlaybackStateSample {
  travelledLatLngs: [number, number][];
  remainingLatLngs: [number, number][];
}

export interface TimelineBuildOptions {
  idleGapThresholdMs?: number;
  compressedGapPlaybackMs?: number;
}

/**
 * Converts a GeoJSON LineString history feature (`GET /api/locations/history`) into an
 * in-memory playback timeline with honest idle-gap compression.
 * Returns `null` when fewer than 2 valid points exist. Never logs or persists coordinates.
 */
export function buildPlaybackTimeline(
  data: HistoryFeature | undefined,
  options: TimelineBuildOptions = {},
): PlaybackTimeline | null {
  const coords = data?.geometry?.coordinates;
  const timestamps = data?.properties.timestamps;
  if (!coords || !timestamps || coords.length < 2 || coords.length !== timestamps.length) {
    return null;
  }

  const idleGapThresholdMs = options.idleGapThresholdMs ?? IDLE_GAP_THRESHOLD_MS;
  const compressedGapPlaybackMs = options.compressedGapPlaybackMs ?? COMPRESSED_GAP_PLAYBACK_MS;

  const rawPoints: Array<{ lat: number; lng: number; timeMs: number }> = [];
  for (let i = 0; i < coords.length; i++) {
    const coord = coords[i]!;
    const parsedTime = Date.parse(timestamps[i]!);
    if (!Number.isFinite(parsedTime) || !Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) {
      continue;
    }
    rawPoints.push({ lat: coord[1], lng: coord[0], timeMs: parsedTime });
  }

  if (rawPoints.length < 2) return null;

  const points: PlaybackPoint[] = [
    {
      lat: rawPoints[0]!.lat,
      lng: rawPoints[0]!.lng,
      timeMs: rawPoints[0]!.timeMs,
      playbackMs: 0,
    },
  ];
  const segments: PlaybackSegment[] = [];

  let cursorPlaybackMs = 0;
  for (let i = 0; i < rawPoints.length - 1; i++) {
    const a = rawPoints[i]!;
    const b = rawPoints[i + 1]!;
    const realDurationMs = Math.max(0, b.timeMs - a.timeMs);
    const compressed = realDurationMs > idleGapThresholdMs;
    const playbackDurationMs = compressed
      ? compressedGapPlaybackMs
      : Math.max(realDurationMs, MIN_SEGMENT_PLAYBACK_MS);

    const startPlaybackMs = cursorPlaybackMs;
    const endPlaybackMs = cursorPlaybackMs + playbackDurationMs;
    cursorPlaybackMs = endPlaybackMs;

    segments.push({
      index: i,
      startPlaybackMs,
      endPlaybackMs,
      playbackDurationMs,
      startTimeMs: a.timeMs,
      endTimeMs: b.timeMs,
      realDurationMs,
      compressed,
      startFraction: 0,
      endFraction: 0,
    });

    points.push({
      lat: b.lat,
      lng: b.lng,
      timeMs: b.timeMs,
      playbackMs: endPlaybackMs,
    });
  }

  const totalPlaybackMs = cursorPlaybackMs;
  for (const seg of segments) {
    seg.startFraction = totalPlaybackMs > 0 ? seg.startPlaybackMs / totalPlaybackMs : 0;
    seg.endFraction = totalPlaybackMs > 0 ? seg.endPlaybackMs / totalPlaybackMs : 1;
  }

  const startTimeMs = points[0]!.timeMs;
  const endTimeMs = points[points.length - 1]!.timeMs;

  return {
    points,
    segments,
    totalPlaybackMs,
    totalRealMs: Math.max(0, endTimeMs - startTimeMs),
    startTimeMs,
    endTimeMs,
    spansMultipleDays: trailSpansMultipleDays(startTimeMs, endTimeMs),
    compressedGaps: segments.filter((s) => s.compressed),
  };
}

/**
 * Zero-allocation binary search sample of the interpolated playhead position and metadata
 * at a given playback timeline offset (ms). Used on every animation frame and UI tick.
 */
export function samplePlaybackState(
  timeline: PlaybackTimeline,
  rawPlaybackMs: number,
): PlaybackStateSample {
  const playbackMs = Math.max(0, Math.min(rawPlaybackMs, timeline.totalPlaybackMs));
  const { points, segments } = timeline;

  // Binary search for the segment containing playbackMs
  let lo = 0;
  let hi = segments.length - 1;
  let segIndex = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (playbackMs < seg.startPlaybackMs) {
      hi = mid - 1;
    } else if (playbackMs > seg.endPlaybackMs && mid < segments.length - 1) {
      lo = mid + 1;
    } else {
      segIndex = mid;
      break;
    }
  }

  const seg = segments[segIndex]!;
  const startPt = points[segIndex]!;
  const endPt = points[segIndex + 1]!;
  const frac =
    seg.playbackDurationMs > 0
      ? Math.max(0, Math.min(1, (playbackMs - seg.startPlaybackMs) / seg.playbackDurationMs))
      : 1;

  const lat = startPt.lat + (endPt.lat - startPt.lat) * frac;
  const lng = startPt.lng + (endPt.lng - startPt.lng) * frac;
  const timeMs = Math.round(startPt.timeMs + (endPt.timeMs - startPt.timeMs) * frac);
  const pointIndex = frac >= 0.999 ? segIndex + 1 : segIndex;

  return {
    lat,
    lng,
    timeMs,
    playbackMs,
    segmentIndex: segIndex,
    pointIndex,
    segmentFraction: frac,
    inCompressedGap: seg.compressed && frac > 0 && frac < 1,
    compressedGapRealMs: seg.compressed ? seg.realDurationMs : null,
  };
}

/**
 * Samples the interpolated position, timestamp, and travelled/remaining polyline split
 * at a given playback timeline offset (ms).
 */
export function samplePlaybackTimeline(
  timeline: PlaybackTimeline,
  rawPlaybackMs: number,
): PlaybackSample {
  const state = samplePlaybackState(timeline, rawPlaybackMs);
  const { points } = timeline;

  const travelledLatLngs: [number, number][] = [];
  for (let i = 0; i <= state.segmentIndex; i++) {
    travelledLatLngs.push([points[i]!.lat, points[i]!.lng]);
  }
  if (state.segmentFraction > 0) {
    travelledLatLngs.push([state.lat, state.lng]);
  }

  const remainingLatLngs: [number, number][] = [[state.lat, state.lng]];
  for (let i = state.segmentIndex + 1; i < points.length; i++) {
    remainingLatLngs.push([points[i]!.lat, points[i]!.lng]);
  }

  return {
    ...state,
    travelledLatLngs,
    remainingLatLngs,
  };
}

/**
 * Steps cleanly to the next or previous recorded point in the timeline (used by keyboard
 * ArrowLeft / ArrowRight and reduced-motion stepped playback).
 */
export function stepPlaybackPoint(
  timeline: PlaybackTimeline,
  currentPlaybackMs: number,
  direction: -1 | 1,
): number {
  const { points } = timeline;
  const clamped = Math.max(0, Math.min(currentPlaybackMs, timeline.totalPlaybackMs));
  const epsilon = 1;

  if (direction === 1) {
    for (const pt of points) {
      if (pt.playbackMs > clamped + epsilon) {
        return pt.playbackMs;
      }
    }
    return timeline.totalPlaybackMs;
  }

  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i]!.playbackMs < clamped - epsilon) {
      return points[i]!.playbackMs;
    }
  }
  return 0;
}

/**
 * Returns true when the start and end timestamps fall on different local calendar days.
 */
export function trailSpansMultipleDays(startTimeMs: number, endTimeMs: number): boolean {
  const start = new Date(startTimeMs);
  const end = new Date(endTimeMs);
  return (
    start.getFullYear() !== end.getFullYear() ||
    start.getMonth() !== end.getMonth() ||
    start.getDate() !== end.getDate()
  );
}

const TIME_ONLY_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * Formats a playback timestamp in local time.
 * Single-day trails stay time-only ("14:32:05"); multi-day trails include the short date
 * ("Dec 7, 14:32:05") so 7d windows clearly show which day the playhead is on.
 */
export function formatPlaybackTime(timeMs: number, includeDate = false): string {
  return includeDate ? DATE_TIME_FORMATTER.format(timeMs) : TIME_ONLY_FORMATTER.format(timeMs);
}

export function formatDurationCompact(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1_000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}
