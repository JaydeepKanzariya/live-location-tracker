import type { SessionUser } from '@llt/contracts';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Switch from '@radix-ui/react-switch';
import * as Tooltip from '@radix-ui/react-tooltip';
import { AlertTriangle, CheckCircle2, Command, LogOut, Radio } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { formatAccuracy, formatSpeedKmh, initialsFromName, shortUserId } from '../../lib/geo.js';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { useUiStore } from '../../store/useUiStore.js';

export interface StatusIslandProps {
  user: SessionUser;
  acquiringGps: boolean;
  isPhone: boolean;
  onToggleSharing: () => void;
}

const HUD_SPRING = { type: 'spring' as const, stiffness: 380, damping: 30 };

export function StatusIsland({ user, acquiringGps, isPhone, onToggleSharing }: StatusIslandProps) {
  const connectionState = usePresenceStore((s) => s.connectionState);
  const isSharing = usePresenceStore((s) => s.isSharing);
  const selfLocal = usePresenceStore((s) => s.selfLocal);
  const selfEcho = usePresenceStore((s) => s.selfEcho);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);

  // Brief Kafka echo heartbeat pulse whenever a new own confirmed event arrives
  const lastPulseIdRef = useRef<string | null>(null);
  const [echoPulseKey, setEchoPulseKey] = useState(0);
  useEffect(() => {
    if (
      selfEcho.status === 'confirmed' &&
      selfEcho.lastConfirmedEventId &&
      selfEcho.lastConfirmedEventId !== lastPulseIdRef.current
    ) {
      lastPulseIdRef.current = selfEcho.lastConfirmedEventId;
      setEchoPulseKey((k) => k + 1);
    }
  }, [selfEcho.status, selfEcho.lastConfirmedEventId]);

  const isDisconnected = connectionState === 'reconnecting' || connectionState === 'offline';

  const connectionMeta = (() => {
    switch (connectionState) {
      case 'connected':
        return { label: 'Live', dotColor: 'var(--ok)', breathe: true };
      case 'draining':
        return { label: 'Live', dotColor: 'var(--ok)', breathe: true };
      case 'connecting':
        return { label: 'Connecting', dotColor: 'var(--warn)', breathe: true };
      case 'reconnecting':
        return { label: 'Reconnecting', dotColor: 'var(--warn)', breathe: true };
      default:
        return { label: 'Offline', dotColor: 'var(--bad)', breathe: false };
    }
  })();

  const speedLabel = isSharing && selfLocal ? formatSpeedKmh(selfLocal.speedMps) : null;
  const accuracyBadge = isSharing && selfLocal ? formatAccuracy(selfLocal.accuracyM) : null;
  const initials = initialsFromName(user.displayName);

  return (
    <header
      className="pointer-events-none fixed top-3 right-3 left-3 z-[400] flex justify-center sm:top-4 sm:right-4 sm:left-4"
      aria-label="Live telemetry status"
    >
      <motion.div
        layout
        transition={HUD_SPRING}
        data-testid="status-island"
        data-connection-state={connectionState}
        data-echo-status={selfEcho.status}
        className="signal-glass signal-noise pointer-events-auto flex min-h-[44px] max-w-full items-center gap-2.5 rounded-full px-3 py-1.5 sm:gap-3 sm:px-3.5"
      >
        {/* Connection status: colour + word (never colour-only) */}
        <div
          className="flex shrink-0 items-center gap-2"
          role="status"
          aria-live="polite"
          data-testid="connection-status"
        >
          <span
            className={`inline-block h-2 w-2 rounded-full ${connectionMeta.breathe ? 'signal-dot-breathe' : ''}`}
            style={{ backgroundColor: connectionMeta.dotColor }}
            aria-hidden="true"
          />
          <span
            className="text-[12px] font-medium whitespace-nowrap"
            style={{ color: 'var(--text)' }}
          >
            {acquiringGps ? 'Acquiring GPS' : connectionMeta.label}
          </span>
        </div>

        {/* Own-echo confirmation & same-device e2e latency pill (desktop / when sharing) */}
        {isSharing && (
          <>
            <span
              className="hidden h-4 w-px sm:inline-block"
              style={{ backgroundColor: 'var(--border)' }}
              aria-hidden="true"
            />
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <div
                  key={echoPulseKey > 0 && !isDisconnected ? `echo-${echoPulseKey}` : 'echo-idle'}
                  data-testid="echo-status-pill"
                  className={`font-mono-tabular flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                    echoPulseKey > 0 && selfEcho.status === 'confirmed' && !isDisconnected
                      ? 'signal-echo-pulse'
                      : ''
                  }`}
                  style={{
                    backgroundColor:
                      selfEcho.status === 'unconfirmed' || isDisconnected
                        ? 'color-mix(in srgb, var(--warn) 18%, var(--surface-2))'
                        : 'var(--surface-2)',
                    border: `1px solid ${
                      selfEcho.status === 'unconfirmed' || isDisconnected
                        ? 'color-mix(in srgb, var(--warn) 45%, var(--border))'
                        : 'var(--border)'
                    }`,
                    color:
                      selfEcho.status === 'unconfirmed' || isDisconnected
                        ? 'var(--warn)'
                        : selfEcho.status === 'confirmed'
                          ? 'var(--ok)'
                          : 'var(--text-muted)',
                  }}
                >
                  {isDisconnected ? (
                    <>
                      <Radio size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>Paused · offline</span>
                    </>
                  ) : selfEcho.status === 'unconfirmed' ? (
                    <>
                      <AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>Not confirmed</span>
                    </>
                  ) : selfEcho.status === 'confirmed' ? (
                    <>
                      <CheckCircle2 size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>
                        Confirmed
                        {selfEcho.avgLatencyMs !== null ? ` · ${selfEcho.avgLatencyMs} ms` : ''}
                      </span>
                    </>
                  ) : (
                    <>
                      <Radio size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>Confirming</span>
                    </>
                  )}
                </div>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  sideOffset={8}
                  className="signal-solid z-[700] max-w-[240px] rounded-[10px] px-3 py-2 text-[12px]"
                >
                  {selfEcho.status === 'unconfirmed'
                    ? 'No Kafka echo received for your position in over 10s. Peers may not see your latest fix yet.'
                    : 'Your own echoed round-trip time (Socket.IO → Kafka → broadcaster → map), measured on your device clock.'}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          </>
        )}

        {/* Speed & accuracy chips while sharing on desktop */}
        {!isPhone && isSharing && (speedLabel || accuracyBadge) && (
          <div className="hidden items-center gap-1.5 md:flex">
            {speedLabel && (
              <span
                className="font-mono-tabular rounded-full px-2 py-0.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                }}
              >
                {speedLabel}
              </span>
            )}
            {accuracyBadge && (
              <span
                className="font-mono-tabular rounded-full px-2 py-0.5 text-[11px]"
                style={{
                  backgroundColor:
                    accuracyBadge.level === 'good'
                      ? 'var(--surface-2)'
                      : 'color-mix(in srgb, var(--warn) 18%, var(--surface-2))',
                  border: '1px solid var(--border)',
                  color: accuracyBadge.level === 'good' ? 'var(--text-muted)' : 'var(--warn)',
                }}
              >
                {accuracyBadge.label}
              </span>
            )}
          </div>
        )}

        <span
          className="h-4 w-px shrink-0"
          style={{ backgroundColor: 'var(--border)' }}
          aria-hidden="true"
        />

        {/* Share live location toggle */}
        <label className="flex cursor-pointer items-center gap-2 select-none">
          <span
            className="text-[12px] font-medium whitespace-nowrap"
            style={{ color: isSharing ? 'var(--text)' : 'var(--text-muted)' }}
          >
            {isPhone ? (isSharing ? 'Sharing' : 'Share') : 'Share live location'}
          </span>
          <Switch.Root
            checked={isSharing}
            onCheckedChange={onToggleSharing}
            aria-label="Share live location"
            data-testid="share-toggle"
            className="signal-pressable relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 transition-colors"
            style={{
              backgroundColor: isSharing ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: isSharing ? 'var(--accent)' : 'var(--border-2)',
            }}
          >
            <Switch.Thumb
              className="block h-4 w-4 rounded-full transition-transform duration-200"
              style={{
                backgroundColor: isSharing ? 'var(--accent-ink)' : 'var(--text)',
                transform: isSharing ? 'translateX(20px)' : 'translateX(0px)',
              }}
            />
          </Switch.Root>
        </label>

        {/* User menu with plain HTML form POST /auth/logout */}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="user-menu-button"
              className={`signal-pressable flex items-center justify-center gap-2 rounded-full text-left ${
                isPhone ? 'h-11 w-11 p-0' : 'h-8 pr-2 pl-1'
              }`}
              style={{
                backgroundColor: 'var(--surface-2)',
                border: '1px solid var(--border)',
                color: 'var(--text)',
              }}
            >
              <span
                aria-hidden="true"
                className="flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--accent-ink)',
                }}
              >
                {initials}
              </span>
              {!isPhone && (
                <span className="max-w-[110px] truncate text-[12px] font-medium">
                  {user.displayName}
                </span>
              )}
              <span className="sr-only">
                {isPhone ? `${user.displayName} account menu` : 'account menu'}
              </span>
            </button>
          </DropdownMenu.Trigger>

          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={10}
              data-testid="user-menu-content"
              className="signal-solid signal-noise z-[700] w-[240px] rounded-2xl p-2"
            >
              <div className="px-2.5 py-2">
                <p
                  className="m-0 truncate text-[13px] font-semibold"
                  style={{ color: 'var(--text)' }}
                >
                  {user.displayName}
                </p>
                {user.email && (
                  <p
                    className="mt-0.5 mb-0 truncate text-[12px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {user.email}
                  </p>
                )}
                <p
                  className="font-mono-tabular mt-1 mb-0 text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  sub: {shortUserId(user.sub)}
                </p>
              </div>

              <DropdownMenu.Separator
                className="my-1.5 h-px"
                style={{ backgroundColor: 'var(--border)' }}
              />

              <DropdownMenu.Item
                onSelect={() => setCommandPaletteOpen(true)}
                className="flex cursor-pointer items-center justify-between rounded-[10px] px-2.5 py-2 text-[13px] hover:bg-[var(--surface-2)] focus:bg-[var(--surface-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              >
                <span className="flex items-center gap-2">
                  <Command size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span>Command palette</span>
                </span>
                <kbd
                  className="font-mono-tabular rounded px-1.5 py-0.5 text-[11px]"
                  style={{
                    backgroundColor: 'var(--surface-2)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-muted)',
                  }}
                >
                  {typeof navigator !== 'undefined' &&
                  /mac|iphone|ipad/i.test(navigator.platform ?? '')
                    ? '⌘K'
                    : 'Ctrl K'}
                </kbd>
              </DropdownMenu.Item>

              <DropdownMenu.Separator
                className="my-1.5 h-px"
                style={{ backgroundColor: 'var(--border)' }}
              />

              {/* Plain HTML form POST /auth/logout — NEVER fetch (server returns 303 to Keycloak) */}
              <form method="POST" action="/auth/logout" className="m-0 p-0">
                <button
                  type="submit"
                  data-testid="logout-button"
                  className="signal-pressable flex w-full cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-left text-[13px] font-medium hover:bg-[var(--surface-2)]"
                  style={{ color: 'var(--bad)', background: 'transparent', border: 'none' }}
                >
                  <LogOut size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </form>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </motion.div>
    </header>
  );
}
