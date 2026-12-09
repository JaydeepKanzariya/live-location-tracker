import { Pause, Play, RotateCcw, X } from 'lucide-react';
import { useCallback, useRef } from 'react';
import {
  formatDurationCompact,
  formatPlaybackTime,
  samplePlaybackTimeline,
  stepPlaybackPoint,
  type PlaybackTimeline,
} from '../../lib/history-playback.js';
import { usePlaybackStore } from '../../store/usePlaybackStore.js';

export interface HistoryPlaybackBarProps {
  timeline: PlaybackTimeline;
  variant: 'desktop' | 'mobile';
  truncatedCap: number | null;
  onClose: () => void;
}

/**
 * History trail playback scrubber (Part C).
 * Uses a solid surface (`.signal-solid`, NOT a fourth glass island; DESIGN.md §5).
 * - Desktop: docked above ActionDock, right-aligned (never overlaps re-center pill or attribution).
 * - Phone: embedded inside the bottom sheet with >= 44 px touch targets.
 */
export default function HistoryPlaybackBar({
  timeline,
  variant,
  truncatedCap,
  onClose,
}: HistoryPlaybackBarProps) {
  const status = usePlaybackStore((s) => s.status);
  const speed = usePlaybackStore((s) => s.speed);
  const progressMs = usePlaybackStore((s) => s.progressMs);
  const togglePlay = usePlaybackStore((s) => s.togglePlay);
  const cycleSpeed = usePlaybackStore((s) => s.cycleSpeed);
  const seek = usePlaybackStore((s) => s.seek);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const sample = samplePlaybackTimeline(timeline, progressMs);
  const progressPct =
    timeline.totalPlaybackMs > 0
      ? Math.max(0, Math.min(100, (progressMs / timeline.totalPlaybackMs) * 100))
      : 0;

  const currentTimeText = formatPlaybackTime(sample.timeMs, timeline.spansMultipleDays);
  const startTimeText = formatPlaybackTime(timeline.startTimeMs, timeline.spansMultipleDays);
  const endTimeText = formatPlaybackTime(timeline.endTimeMs, timeline.spansMultipleDays);
  const ariaValueText = `${currentTimeText} (point ${sample.pointIndex + 1} of ${timeline.points.length})`;

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      seek(ratio * timeline.totalPlaybackMs);
    },
    [seek, timeline.totalPlaybackMs],
  );

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    seekFromClientX(e.clientX);
    e.currentTarget.focus();
  };

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    seekFromClientX(e.clientX);
  };

  const handleTrackPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      seek(stepPlaybackPoint(timeline, progressMs, 1));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      seek(stepPlaybackPoint(timeline, progressMs, -1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      seek(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      seek(timeline.totalPlaybackMs);
    }
  };

  const isMobile = variant === 'mobile';
  const btnSizeClass = isMobile ? 'h-11 w-11' : 'h-9 w-9';
  const speedSizeClass = isMobile ? 'h-11 min-w-[48px]' : 'h-9 min-w-[42px]';
  const isPlaying = status === 'playing';
  const isEnded = status === 'ended';

  return (
    <section
      data-testid="history-playback-bar"
      aria-label="History trail playback"
      className={
        isMobile
          ? 'mt-2.5 rounded-[12px] p-3'
          : 'signal-solid signal-noise pointer-events-auto w-[356px] max-w-[calc(100vw-32px)] rounded-2xl p-3.5'
      }
      style={
        isMobile
          ? {
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
            }
          : undefined
      }
    >
      {/* Header row: title + current local timestamp + close */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-muted)' }}
          >
            Replay
          </span>
          <span
            data-testid="playback-timestamp"
            className="font-mono-tabular whitespace-nowrap text-[12px] font-semibold"
            style={{ color: 'var(--text)' }}
          >
            {currentTimeText}
          </span>
          <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {sample.pointIndex + 1}/{timeline.points.length}
          </span>
        </div>

        <button
          type="button"
          onClick={onClose}
          data-testid="playback-close"
          aria-label="Close history playback"
          className={`signal-pressable flex shrink-0 cursor-pointer items-center justify-center rounded-[8px] ${
            isMobile ? 'h-11 w-11' : 'h-7 w-7'
          }`}
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border)',
            color: 'var(--text-muted)',
          }}
        >
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      {/* Honest status line for compressed idle gaps or API point-limit truncation */}
      {(sample.inCompressedGap || timeline.compressedGaps.length > 0 || truncatedCap !== null) && (
        <div
          className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {sample.inCompressedGap && sample.compressedGapRealMs !== null ? (
            <span
              data-testid="playback-gap-indicator"
              className="font-mono-tabular rounded-full px-2 py-0.5"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--warn) 16%, var(--surface-2))',
                border: '1px solid color-mix(in srgb, var(--warn) 40%, var(--border))',
                color: 'var(--warn)',
              }}
            >
              Idle {formatDurationCompact(sample.compressedGapRealMs)} · compressed
            </span>
          ) : timeline.compressedGaps.length > 0 ? (
            <span className="font-mono-tabular">
              {timeline.compressedGaps.length} idle gap
              {timeline.compressedGaps.length === 1 ? '' : 's'} (&gt;2m) compressed
            </span>
          ) : null}

          {truncatedCap !== null && (
            <span data-testid="playback-limit-notice">
              Showing the most recent {truncatedCap.toLocaleString()} points
            </span>
          )}
        </div>
      )}

      {/* Controls + real slider */}
      <div className="mt-2.5 flex items-center gap-2.5">
        <button
          type="button"
          onClick={togglePlay}
          data-testid="playback-play-toggle"
          aria-label={
            isPlaying
              ? 'Pause history playback'
              : isEnded
                ? 'Replay history from start'
                : 'Play history'
          }
          className={`signal-pressable flex shrink-0 cursor-pointer items-center justify-center rounded-[10px] ${btnSizeClass}`}
          style={{
            backgroundColor: 'var(--accent)',
            color: 'var(--accent-ink)',
            border: 'none',
          }}
        >
          {isPlaying ? (
            <Pause size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : isEnded ? (
            <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Play size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>

        {/* Accessible slider with honest compressed-gap markers */}
        <div className="min-w-0 flex-1">
          <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            data-testid="playback-slider"
            aria-label="History playback position"
            aria-valuemin={0}
            aria-valuemax={Math.round(timeline.totalPlaybackMs)}
            aria-valuenow={Math.round(progressMs)}
            aria-valuetext={ariaValueText}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onPointerCancel={handleTrackPointerUp}
            onKeyDown={handleSliderKeyDown}
            className="relative flex h-9 cursor-pointer touch-none items-center rounded-[8px] select-none"
          >
            {/* Base track */}
            <div
              className="relative h-1.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--surface-2)', border: '1px solid var(--border)' }}
            >
              {/* Travelled accent fill */}
              <div
                className="absolute inset-y-0 left-0 rounded-full"
                style={{
                  width: `${progressPct}%`,
                  backgroundColor: 'var(--accent)',
                }}
              />

              {/* Honest compressed idle-gap markers on the slider track */}
              {timeline.compressedGaps.map((gap) => (
                <span
                  key={gap.index}
                  aria-hidden="true"
                  title={`Idle ${formatDurationCompact(gap.realDurationMs)} compressed`}
                  className="signal-playback-gap-marker absolute inset-y-0"
                  style={{
                    left: `${(gap.startFraction * 100).toFixed(2)}%`,
                    width: `${Math.max(1.5, (gap.endFraction - gap.startFraction) * 100).toFixed(2)}%`,
                  }}
                />
              ))}
            </div>

            {/* Scrubber thumb */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                left: `${progressPct}%`,
                backgroundColor: 'var(--accent)',
                border: '2px solid var(--bg)',
                boxShadow: '0 2px 8px rgb(var(--accent-rgb) / 0.45)',
              }}
            />
          </div>

          <div
            className="font-mono-tabular mt-1 flex items-center justify-between gap-2 text-[10px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span className="whitespace-nowrap">{startTimeText}</span>
            <span className="whitespace-nowrap">{endTimeText}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={cycleSpeed}
          data-testid="playback-speed"
          aria-label={`Playback speed ${speed}×`}
          className={`signal-pressable font-mono-tabular flex shrink-0 cursor-pointer items-center justify-center rounded-[10px] px-2 text-[12px] font-semibold ${speedSizeClass}`}
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
          }}
        >
          {speed}×
        </button>
      </div>
    </section>
  );
}
