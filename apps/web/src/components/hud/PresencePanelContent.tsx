import type { SessionUser } from '@llt/contracts';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  Info,
  MapPin,
  Navigation,
  Play,
  Route,
  Terminal,
  Trash2,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  DEFAULT_HISTORY_LIMIT,
  type HistoryFeature,
  type HistoryWindowSpec,
} from '../../api/history.js';
import type { GeoPermissionState } from '../../hooks/useGeolocationStream.js';
import {
  formatAccuracy,
  formatCoordinates,
  formatFreshness,
  formatSpeedKmh,
  initialsFromName,
  peerRingColor,
  shortUserId,
} from '../../lib/geo.js';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { useUiStore } from '../../store/useUiStore.js';

export interface PresencePanelContentProps {
  user: SessionUser;
  isPhone?: boolean;
  permission: GeoPermissionState;
  showPromptExplainer: boolean;
  onConfirmPrompt: () => void;
  onDismissPrompt: () => void;
  onUseSimulator: () => void;
  onFlyToPeer: (userId: string, lat: number, lng: number) => void;
  onCenterOnSelf: () => void;
  historyVisible: boolean;
  historyWindow: HistoryWindowSpec;
  onChangeHistoryWindow: (windowSpec: HistoryWindowSpec) => void;
  historyLoading: boolean;
  historyError: boolean;
  historyData: HistoryFeature | undefined;
  onOpenPlayback: () => void;
  playbackOpen: boolean;
  mobilePlaybackSlot?: React.ReactNode;
  onEraseHistory: () => void;
  erasingHistory: boolean;
  simulatorEnabled: boolean;
}

export function PresencePanelContent({
  user,
  isPhone = false,
  permission,
  showPromptExplainer,
  onConfirmPrompt,
  onDismissPrompt,
  onUseSimulator,
  onFlyToPeer,
  onCenterOnSelf,
  historyVisible,
  historyWindow,
  onChangeHistoryWindow,
  historyLoading,
  historyError,
  historyData,
  onOpenPlayback,
  playbackOpen,
  mobilePlaybackSlot,
  onEraseHistory,
  erasingHistory,
  simulatorEnabled,
}: PresencePanelContentProps) {
  const peers = usePresenceStore((s) => s.peers);
  const isSharing = usePresenceStore((s) => s.isSharing);
  const selfLocal = usePresenceStore((s) => s.selfLocal);
  const selfEcho = usePresenceStore((s) => s.selfEcho);
  const eventsLog = usePresenceStore((s) => s.eventsLog);
  const theme = useUiStore((s) => s.theme);
  const selectedUserId = useUiStore((s) => s.selectedUserId);
  const eventLogOpen = useUiStore((s) => s.eventLogOpen);
  const setEventLogOpen = useUiStore((s) => s.setEventLogOpen);
  const permissionCardDismissed = useUiStore((s) => s.permissionCardDismissed);
  const setPermissionCardDismissed = useUiStore((s) => s.setPermissionCardDismissed);
  const [confirmErase, setConfirmErase] = useState(false);

  // Tick every second so freshness labels ("2s ago") stay live
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  const peerList = Object.values(peers)
    .filter((p) => p.entry.userId !== user.sub)
    .sort((a, b) => a.entry.displayName.localeCompare(b.entry.displayName));

  const copyText = (text: string, successLabel: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => toast.success(successLabel),
      () => toast.error('Clipboard unavailable'),
    );
  };

  const handleRowPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`);
  };

  const selfCoords = selfLocal ? formatCoordinates(selfLocal.lat, selfLocal.lng) : null;
  const selfSpeed = selfLocal ? formatSpeedKmh(selfLocal.speedMps) : null;
  const selfAccuracy = selfLocal ? formatAccuracy(selfLocal.accuracyM) : null;

  return (
    <div className="flex flex-col gap-3">
      {/* Permission prompt explainer */}
      {showPromptExplainer && (
        <section
          data-testid="permission-prompt-card"
          aria-label="Location permission explainer"
          className="rounded-[12px] p-3.5"
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border-2)',
          }}
        >
          <div className="flex items-start gap-2.5">
            <Compass
              size={18}
              strokeWidth={1.5}
              className="mt-0.5 shrink-0"
              style={{ color: 'var(--accent)' }}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                Allow location access to share live
              </p>
              <p className="mt-1 mb-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Your browser will ask to share GPS coordinates. Coordinates stream only while the
                toggle is on and stop immediately when you switch it off or sign out.
              </p>
              <p
                className="mt-1.5 mb-0 flex items-start gap-1.5 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
                data-testid="mobile-background-notice"
              >
                <Info size={13} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  On phones, sharing only runs while this app stays open on screen — mobile browsers
                  pause background tabs.
                </span>
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="confirm-location-permission"
                  onClick={onConfirmPrompt}
                  className="signal-pressable rounded-[10px] px-3 py-1.5 text-[12px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--accent-ink)',
                  }}
                >
                  Continue &amp; allow
                </button>
                <button
                  type="button"
                  onClick={onDismissPrompt}
                  className="signal-pressable rounded-[10px] px-3 py-1.5 text-[12px] font-medium"
                  style={{
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-muted)',
                  }}
                >
                  Not now
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Permission denied inline recovery card — collapsible so it never covers the map permanently */}
      {permission === 'denied' &&
        (permissionCardDismissed ? (
          <button
            type="button"
            data-testid="expand-permission-denied"
            onClick={() => setPermissionCardDismissed(false)}
            className="signal-pressable flex w-full cursor-pointer items-center justify-between gap-2 rounded-[12px] px-3 py-2.5 text-left"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--warn) 12%, var(--surface-2))',
              border: '1px solid color-mix(in srgb, var(--warn) 40%, var(--border))',
              color: 'var(--text)',
            }}
          >
            <span className="flex min-w-0 items-center gap-2 text-[12px] font-medium">
              <AlertTriangle
                size={15}
                strokeWidth={1.5}
                className="shrink-0"
                style={{ color: 'var(--warn)' }}
                aria-hidden="true"
              />
              <span className="truncate">Location access is blocked</span>
            </span>
            <span
              className="shrink-0 text-[11px] font-medium"
              style={{ color: 'var(--warn)' }}
            >
              Show help
            </span>
          </button>
        ) : (
          <section
            role="alert"
            data-testid="permission-denied-card"
            className="rounded-[12px] p-3.5"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--warn) 12%, var(--surface-2))',
              border: '1px solid color-mix(in srgb, var(--warn) 40%, var(--border))',
            }}
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                size={18}
                strokeWidth={1.5}
                className="mt-0.5 shrink-0"
                style={{ color: 'var(--warn)' }}
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                    Location access is blocked
                  </p>
                  <button
                    type="button"
                    data-testid="collapse-permission-denied"
                    aria-label="Collapse location permission help"
                    onClick={() => setPermissionCardDismissed(true)}
                    className="signal-pressable shrink-0 cursor-pointer rounded-[8px] px-2 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    Hide
                  </button>
                </div>
                <p className="mt-1 mb-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  You can still watch other live users in read-only mode. To broadcast your own
                  position:
                </p>
                <ol
                  className="mt-2 mb-0 list-decimal pl-4 text-[12px] leading-relaxed"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <li>Click the site settings icon beside the address bar.</li>
                  <li>Change Location permission to Allow (Chrome / Edge / Safari / Firefox).</li>
                  <li>Reload the page or toggle Share live location again.</li>
                </ol>
                {simulatorEnabled && (
                  <button
                    type="button"
                    data-testid="denied-use-simulator"
                    onClick={onUseSimulator}
                    className="signal-pressable mt-3 inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-[12px] font-medium"
                    style={{
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border-2)',
                      color: 'var(--text)',
                    }}
                  >
                    <Route size={14} strokeWidth={1.5} aria-hidden="true" />
                    <span>Use simulator</span>
                  </button>
                )}
              </div>
            </div>
          </section>
        ))}

      {/* Position unavailable / timeout inline warning */}
      {(permission === 'unavailable' || permission === 'timeout') && (
        <section
          role="status"
          data-testid="permission-unavailable-card"
          className="rounded-[12px] p-3.5"
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border-2)',
          }}
        >
          <p className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
            {permission === 'timeout' ? 'GPS fix timed out — retrying' : 'GPS position unavailable'}
          </p>
          <p className="mt-1 mb-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            {permission === 'timeout'
              ? 'Still waiting for a fresh coordinate lock from your device.'
              : 'This browser could not acquire a hardware position. You can stream a simulated loop instead.'}
          </p>
          {simulatorEnabled && (
            <button
              type="button"
              onClick={onUseSimulator}
              className="signal-pressable mt-2.5 inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-[12px] font-medium"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-2)',
                color: 'var(--text)',
              }}
            >
              <Route size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>Use simulator</span>
            </button>
          )}
        </section>
      )}

      {/* YOU section */}
      <div>
        <h2
          className="m-0 mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em]"
          style={{ color: 'var(--text-muted)' }}
        >
          You
        </h2>
        <div
          className="rounded-[12px] p-3"
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onCenterOnSelf}
              disabled={!selfLocal}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-default"
              style={{ background: 'transparent', border: 'none', padding: 0, color: 'inherit' }}
            >
              <span
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--accent-ink)',
                }}
              >
                {initialsFromName(user.displayName)}
              </span>
              <div className="min-w-0 flex-1">
                <p
                  className="m-0 truncate text-[13px] font-semibold"
                  style={{ color: 'var(--text)' }}
                >
                  {user.displayName}
                </p>
                <p
                  className="font-mono-tabular m-0 text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {shortUserId(user.sub)} · {isSharing ? 'Broadcasting' : 'Not sharing'}
                </p>
              </div>
            </button>

            {selfEcho.lastPartition !== null && selfEcho.lastOffset !== null && (
              <span
                title="Latest Kafka partition and offset for your stream"
                className="font-mono-tabular shrink-0 rounded-full px-2 py-0.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-muted)',
                }}
              >
                p{selfEcho.lastPartition}@{selfEcho.lastOffset}
              </span>
            )}
          </div>

          {selfCoords && (
            <div
              className="mt-2.5 flex items-center justify-between gap-2 border-t pt-2"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text)' }}>
                  {selfCoords}
                </span>
                {selfSpeed && (
                  <span
                    className="font-mono-tabular text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    · {selfSpeed}
                  </span>
                )}
                {selfAccuracy && (
                  <span
                    className="font-mono-tabular text-[11px]"
                    style={{
                      color: selfAccuracy.level === 'good' ? 'var(--text-muted)' : 'var(--warn)',
                    }}
                  >
                    · {selfAccuracy.label}
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label="Copy your coordinates"
                onClick={() => copyText(selfCoords, 'Coordinates copied')}
                className={`signal-pressable flex items-center gap-1 rounded-[8px] px-2.5 text-[11px] font-medium ${
                  isPhone ? 'min-h-[44px]' : 'h-7'
                }`}
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                }}
              >
                <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>Copy</span>
              </button>
            </div>
          )}

          {isSharing && (
            <p
              className="mt-2 mb-0 flex items-start gap-1.5 text-[11px] md:hidden"
              style={{ color: 'var(--text-muted)' }}
              data-testid="mobile-sharing-screen-note"
            >
              <Info size={13} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>Sharing only runs while the app is open on screen.</span>
            </p>
          )}
        </div>
      </div>

      {/* ON THE MAP peers section */}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <h2
            className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
            style={{ color: 'var(--text-muted)' }}
          >
            On the map
          </h2>
          <span
            className="font-mono-tabular text-[11px]"
            style={{ color: 'var(--text-muted)' }}
            data-testid="peer-count"
          >
            {peerList.length} peer{peerList.length === 1 ? '' : 's'}
          </span>
        </div>

        {peerList.length === 0 ? (
          <div
            data-testid="empty-peers-state"
            className="rounded-[12px] p-3.5"
            style={{
              backgroundColor: 'var(--surface-2)',
              border: '1px solid var(--border)',
            }}
          >
            <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text)' }}>
              You&apos;re the first one here.
            </p>
            <p
              className="mt-1 mb-0 text-[12px] leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              Open a second window and sign in as another user to see live tracking.
            </p>
            <button
              type="button"
              onClick={() =>
                copyText(
                  import.meta.env.DEV
                    ? `${window.location.origin} — sign in as bob / bob in a second window`
                    : `${window.location.origin} — open a second window and sign in as another user`,
                  'Login hint copied',
                )
              }
              className="signal-pressable mt-2.5 inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-[12px] font-medium"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-2)',
                color: 'var(--text)',
              }}
            >
              <Copy size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>Copy login hint</span>
            </button>
          </div>
        ) : (
          <ul
            className="m-0 flex list-none flex-col gap-1 p-0"
            aria-label="Live users on the map"
            data-testid="peer-list"
          >
            <AnimatePresence initial={false}>
              {peerList.map((peer, idx) => {
                const { entry, isStale, localArrivedAt } = peer;
                const color = peerRingColor(entry.userId, theme);
                const selected = selectedUserId === entry.userId;
                const speed = formatSpeedKmh(entry.speedMps);
                const coords = formatCoordinates(entry.lat, entry.lng);

                return (
                  <motion.li
                    key={entry.userId}
                    layout
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.96 }}
                    transition={{
                      type: 'spring',
                      stiffness: 260,
                      damping: 26,
                      delay: Math.min(idx * 0.06, 0.6),
                    }}
                  >
                    <div
                      onPointerMove={handleRowPointerMove}
                      className="signal-spotlight flex items-center gap-2 rounded-[10px] p-2 transition-colors"
                      style={{
                        backgroundColor: selected ? 'var(--surface-2)' : 'transparent',
                        border: `1px solid ${selected ? 'var(--border-2)' : 'transparent'}`,
                        opacity: isStale ? 0.55 : 1,
                      }}
                    >
                      <button
                        type="button"
                        data-testid={`peer-row-${entry.userId}`}
                        onClick={() => onFlyToPeer(entry.userId, entry.lat, entry.lng)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                        style={{
                          background: 'transparent',
                          border: 'none',
                          padding: 0,
                          color: 'inherit',
                        }}
                      >
                        <span
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                          style={{
                            backgroundColor: 'var(--surface)',
                            border: `2px solid ${isStale ? 'var(--border-2)' : color}`,
                            color: 'var(--text)',
                          }}
                        >
                          {initialsFromName(entry.displayName)}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="truncate text-[13px] font-medium"
                              style={{ color: 'var(--text)' }}
                            >
                              {entry.displayName}
                            </span>
                            {isStale && (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                style={{
                                  backgroundColor: 'var(--surface)',
                                  border: '1px solid var(--border-2)',
                                  color: 'var(--warn)',
                                }}
                              >
                                Idle
                              </span>
                            )}
                          </div>
                          <div
                            className="font-mono-tabular flex items-center gap-1.5 text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <span>{formatFreshness(localArrivedAt, nowMs)}</span>
                            {speed && <span>· {speed}</span>}
                          </div>
                        </div>
                      </button>

                      <button
                        type="button"
                        aria-label={`Copy coordinates for ${entry.displayName}`}
                        onClick={() => copyText(coords, 'Coordinates copied')}
                        className={`signal-pressable flex shrink-0 items-center justify-center rounded-[8px] ${
                          isPhone ? 'h-11 w-11' : 'h-8 w-8'
                        }`}
                        style={{
                          backgroundColor: 'var(--surface-2)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        <Copy size={13} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Fly to ${entry.displayName}`}
                        onClick={() => onFlyToPeer(entry.userId, entry.lat, entry.lng)}
                        className={`signal-pressable flex shrink-0 items-center justify-center rounded-[8px] ${
                          isPhone ? 'h-11 w-11' : 'h-8 w-8'
                        }`}
                        style={{
                          backgroundColor: 'var(--surface-2)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        <Navigation size={13} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ul>
        )}
      </div>

      {/* MY HISTORY TRAIL status card (shown when History toggle is active) */}
      {historyVisible && (
        <section
          data-testid="history-panel-card"
          aria-label="Stored location history"
          className="rounded-[12px] p-3"
          style={{
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <MapPin
                size={14}
                strokeWidth={1.5}
                style={{ color: 'var(--accent)' }}
                aria-hidden="true"
              />
              <h2
                className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em]"
                style={{ color: 'var(--text-muted)' }}
              >
                My history ({historyWindow})
              </h2>
            </div>
            {historyData && (
              <span
                className="font-mono-tabular text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {historyData.properties.count} pt{historyData.properties.count === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {/* Window selector using existing GET /api/locations/history?window=30m|2h|7d */}
          <div
            className="mt-2 inline-flex rounded-[8px] p-0.5"
            style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
            role="group"
            aria-label="History time window"
          >
            {(['30m', '2h', '7d'] as const).map((win) => {
              const active = historyWindow === win;
              return (
                <button
                  key={win}
                  type="button"
                  data-testid={`history-window-${win}`}
                  aria-pressed={active}
                  onClick={() => onChangeHistoryWindow(win)}
                  className="font-mono-tabular signal-pressable cursor-pointer rounded-[6px] px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: active ? 'var(--accent)' : 'transparent',
                    color: active ? 'var(--accent-ink)' : 'var(--text-muted)',
                    border: 'none',
                  }}
                >
                  {win}
                </button>
              );
            })}
          </div>

          {historyLoading ? (
            <div className="mt-2.5 space-y-2" aria-label="Loading history">
              <div className="signal-shimmer h-3 w-3/4 rounded" />
              <div className="signal-shimmer h-3 w-1/2 rounded" />
            </div>
          ) : historyError ? (
            <p className="mt-2 mb-0 text-[12px]" style={{ color: 'var(--bad)' }}>
              History service is temporarily unavailable. Live tracking continues uninterrupted.
            </p>
          ) : !historyData || historyData.properties.count === 0 ? (
            <div data-testid="history-empty-state" className="mt-2">
              <p className="m-0 text-[12px] font-medium" style={{ color: 'var(--text)' }}>
                No stored points in the last {historyWindow}.
              </p>
              <p className="mt-1 mb-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Downsampling keeps roughly 1 point per 10 m moved or 30 s elapsed.
              </p>
            </div>
          ) : (
            <div data-testid="history-data-state" className="mt-2">
              <p className="m-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {historyData.properties.count === 1
                  ? '1 stored point found (at least 2 points are needed to draw or replay a trail).'
                  : `Drawing ${historyData.properties.count} downsampled points from TimescaleDB.`}
              </p>

              {historyData.properties.count >= DEFAULT_HISTORY_LIMIT && (
                <p
                  className="font-mono-tabular mt-1 mb-0 text-[11px]"
                  style={{ color: 'var(--warn)' }}
                >
                  Showing the most recent {DEFAULT_HISTORY_LIMIT.toLocaleString()} points.
                </p>
              )}

              {/* Mobile playback bar renders inline inside the bottom sheet */}
              {mobilePlaybackSlot}

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {historyData.properties.count >= 2 && !playbackOpen && (
                  <button
                    type="button"
                    data-testid="open-history-playback"
                    onClick={onOpenPlayback}
                    className="signal-pressable inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11px] font-semibold"
                    style={{
                      backgroundColor: 'var(--accent)',
                      color: 'var(--accent-ink)',
                      border: 'none',
                    }}
                  >
                    <Play size={11} strokeWidth={1.75} aria-hidden="true" />
                    <span>Play history</span>
                  </button>
                )}

                {!confirmErase ? (
                  <button
                    type="button"
                    onClick={() => setConfirmErase(true)}
                    className="signal-pressable inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>Erase my history</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={erasingHistory}
                      onClick={() => {
                        onEraseHistory();
                        setConfirmErase(false);
                      }}
                      className="signal-pressable rounded-[8px] px-2.5 py-1 text-[11px] font-semibold"
                      style={{
                        backgroundColor: 'var(--bad)',
                        color: 'var(--bad-ink)',
                      }}
                    >
                      {erasingHistory ? 'Erasing…' : 'Confirm erase'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmErase(false)}
                      className="signal-pressable rounded-[8px] px-2.5 py-1 text-[11px]"
                      style={{
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* EVENT LOG accordion (collapsed by default, expanded for demo) */}
      <div className="border-t pt-2.5" style={{ borderColor: 'var(--border)' }}>
        <button
          type="button"
          data-testid="event-log-toggle"
          onClick={() => setEventLogOpen(!eventLogOpen)}
          aria-expanded={eventLogOpen}
          className="flex w-full cursor-pointer items-center justify-between text-left"
          style={{
            background: 'transparent',
            border: 'none',
            padding: 0,
            color: 'var(--text-muted)',
          }}
        >
          <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em]">
            <Terminal size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>Event log</span>
          </span>
          {eventLogOpen ? (
            <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>

        {eventLogOpen && (
          <ul
            data-testid="event-log-list"
            className="font-mono-tabular m-0 mt-2 flex max-h-[140px] list-none flex-col gap-1 overflow-y-auto p-0 text-[11px]"
          >
            {eventsLog.length === 0 ? (
              <li style={{ color: 'var(--text-muted)' }}>No events yet.</li>
            ) : (
              eventsLog.slice(0, 15).map((ev) => (
                <li
                  key={ev.id}
                  className="flex items-center justify-between gap-2 rounded px-2 py-1"
                  style={{ backgroundColor: 'var(--surface-2)', color: 'var(--text)' }}
                >
                  <span className="truncate">{ev.summary}</span>
                  {ev.meta && (
                    <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                      {ev.meta}
                    </span>
                  )}
                </li>
              ))
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
