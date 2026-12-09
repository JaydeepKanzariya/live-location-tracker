import * as Tooltip from '@radix-ui/react-tooltip';
import { Command, Crosshair, History, Moon, Route, Sun } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { useUiStore } from '../../store/useUiStore.js';

export interface ActionDockProps {
  isPhone: boolean;
  simulatorEnabled: boolean;
  onRecenter: () => void;
  onToggleSimulator: () => void;
  onToggleTheme: () => void;
  onToggleHistory: () => void;
  /** Desktop-only solid playback bar docked right-aligned above ActionDock. */
  playbackSlot?: React.ReactNode;
}

const HUD_SPRING = { type: 'spring' as const, stiffness: 380, damping: 30 };

function commandPaletteShortcutHint(): string {
  if (typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '')) {
    return '⌘K';
  }
  return 'Ctrl K';
}

interface DockButtonProps {
  label: string;
  shortcut?: string;
  active?: boolean;
  disabled?: boolean;
  testId: string;
  isPhone: boolean;
  onClick: () => void;
  children: React.ReactNode;
}

function DockButton({
  label,
  shortcut,
  active,
  disabled,
  testId,
  isPhone,
  onClick,
  children,
}: DockButtonProps) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          data-testid={testId}
          aria-label={shortcut ? `${label} (${shortcut})` : label}
          aria-pressed={active}
          disabled={disabled}
          onClick={onClick}
          className={`signal-pressable flex cursor-pointer items-center justify-center rounded-[10px] disabled:cursor-not-allowed disabled:opacity-45 ${
            isPhone ? 'h-11 w-11' : 'h-10 w-10'
          }`}
          style={{
            backgroundColor: active ? 'var(--accent)' : 'transparent',
            color: active ? 'var(--accent-ink)' : 'var(--text)',
            border: 'none',
          }}
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="left"
          sideOffset={10}
          className="signal-solid z-[700] flex items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[12px]"
        >
          <span>{label}</span>
          {shortcut && (
            <kbd
              className="font-mono-tabular rounded px-1.5 py-0.5 text-[10px]"
              style={{
                backgroundColor: 'var(--surface-2)',
                border: '1px solid var(--border)',
                color: 'var(--text-muted)',
              }}
            >
              {shortcut}
            </kbd>
          )}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function ActionDock({
  isPhone,
  simulatorEnabled,
  onRecenter,
  onToggleSimulator,
  onToggleTheme,
  onToggleHistory,
  playbackSlot,
}: ActionDockProps) {
  const isSharing = usePresenceStore((s) => s.isSharing);
  const selfLocal = usePresenceStore((s) => s.selfLocal);
  const theme = useUiStore((s) => s.theme);
  const historyVisible = useUiStore((s) => s.historyVisible);
  const simulatorActive = useUiStore((s) => s.simulatorActive);
  const isFollowing = useUiStore((s) => s.isFollowing);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);

  const showRecenterPill = isSharing && selfLocal !== null && !isFollowing;

  return (
    <div
      className={`pointer-events-none fixed right-3 z-[360] flex flex-col items-end gap-2.5 sm:right-4 ${
        isPhone ? 'bottom-[112px]' : 'bottom-7'
      }`}
      aria-label="Map actions"
    >
      {/* Solid history playback bar docked above ActionDock, right-aligned (desktop only) */}
      {!isPhone && playbackSlot}

      <div className="flex items-end gap-2.5">
        {/* Floating glass Re-center pill appears whenever manual pan/zoom releases follow-me */}
        <AnimatePresence>
          {showRecenterPill && (
            <motion.button
              key="recenter-pill"
              type="button"
              initial={{ opacity: 0, x: 10, scale: 0.95 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 10, scale: 0.95 }}
              transition={HUD_SPRING}
              onClick={onRecenter}
              data-testid="recenter-pill"
              className="signal-glass signal-noise signal-pressable pointer-events-auto flex h-11 cursor-pointer items-center gap-2 rounded-full px-4 text-[13px] font-medium"
              style={{ color: 'var(--text)', border: 'none' }}
            >
              <Crosshair
                size={15}
                strokeWidth={1.5}
                style={{ color: 'var(--accent)' }}
                aria-hidden="true"
              />
              <span>Re-center</span>
            </motion.button>
          )}
        </AnimatePresence>

        {/* Action dock — third and final glass island */}
        <nav
          aria-label="Map controls"
          data-testid="action-dock"
          className="signal-glass signal-noise pointer-events-auto flex flex-col gap-1 rounded-2xl p-1.5"
        >
          <DockButton
            label={isFollowing ? 'Following your location' : 'Re-center on me'}
            active={isSharing && isFollowing}
            disabled={!selfLocal}
            testId="dock-recenter"
            isPhone={isPhone}
            onClick={onRecenter}
          >
            <Crosshair size={18} strokeWidth={1.5} aria-hidden="true" />
          </DockButton>

          <DockButton
            label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            testId="dock-theme"
            isPhone={isPhone}
            onClick={onToggleTheme}
          >
            {theme === 'dark' ? (
              <Sun size={18} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Moon size={18} strokeWidth={1.5} aria-hidden="true" />
            )}
          </DockButton>

          <DockButton
            label={historyVisible ? 'Hide my history trail' : 'Show my history trail'}
            active={historyVisible}
            testId="dock-history"
            isPhone={isPhone}
            onClick={onToggleHistory}
          >
            <History size={18} strokeWidth={1.5} aria-hidden="true" />
          </DockButton>

          {simulatorEnabled && (
            <DockButton
              label={simulatorActive ? 'Stop route simulator' : 'Simulate movement loop'}
              active={simulatorActive}
              testId="dock-simulator"
              isPhone={isPhone}
              onClick={onToggleSimulator}
            >
              <Route size={18} strokeWidth={1.5} aria-hidden="true" />
            </DockButton>
          )}

          <DockButton
            label="Command palette"
            shortcut={commandPaletteShortcutHint()}
            testId="dock-command-palette"
            isPhone={isPhone}
            onClick={() => setCommandPaletteOpen(true)}
          >
            <Command size={18} strokeWidth={1.5} aria-hidden="true" />
          </DockButton>
        </nav>
      </div>
    </div>
  );
}
