import type { SessionUser } from '@llt/contracts';
import * as Dialog from '@radix-ui/react-dialog';
import { Command } from 'cmdk';
import {
  Clock,
  Crosshair,
  History,
  Moon,
  Play,
  Radio,
  Route,
  Search,
  Sparkles,
  Sun,
  User,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { parsePaletteCommand, type PalettePeerCandidate } from '../../lib/palette-commands.js';
import { usePlaybackStore } from '../../store/usePlaybackStore.js';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { useUiStore } from '../../store/useUiStore.js';

export interface CommandPaletteProps {
  user: SessionUser;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  simulatorEnabled: boolean;
  onFlyToPeer: (userId: string, lat: number, lng: number) => void;
  onShowIdlePeers: (idlePeers: PalettePeerCandidate[]) => void;
  onRecenter: () => void;
  onToggleSharing: () => void;
  onToggleHistory: () => void;
  onPlayHistory: () => void;
  onToggleTheme: () => void;
  onToggleSimulator: () => void;
}

export default function CommandPalette({
  user,
  open,
  onOpenChange,
  simulatorEnabled,
  onFlyToPeer,
  onShowIdlePeers,
  onRecenter,
  onToggleSharing,
  onToggleHistory,
  onPlayHistory,
  onToggleTheme,
  onToggleSimulator,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const peers = usePresenceStore((s) => s.peers);
  const isSharing = usePresenceStore((s) => s.isSharing);
  const selfLocal = usePresenceStore((s) => s.selfLocal);
  const theme = useUiStore((s) => s.theme);
  const historyVisible = useUiStore((s) => s.historyVisible);
  const simulatorActive = useUiStore((s) => s.simulatorActive);
  const playbackStatus = usePlaybackStore((s) => s.status);

  const otherPeers = Object.values(peers).filter((p) => p.entry.userId !== user.sub);
  const candidates: PalettePeerCandidate[] = useMemo(
    () =>
      otherPeers.map((p) => ({
        userId: p.entry.userId,
        displayName: p.entry.displayName,
        lat: p.entry.lat,
        lng: p.entry.lng,
        isStale: p.isStale,
      })),
    [otherPeers],
  );

  const parsedCommand = useMemo(() => parsePaletteCommand(query, candidates), [query, candidates]);

  const run = (fn: () => void) => {
    setQuery('');
    onOpenChange(false);
    fn();
  };

  const runParsedCommand = () => {
    if (!parsedCommand) return;
    switch (parsedCommand.kind) {
      case 'fly_to_peer':
        run(() =>
          onFlyToPeer(parsedCommand.peer.userId, parsedCommand.peer.lat, parsedCommand.peer.lng),
        );
        break;
      case 'show_idle':
        run(() => onShowIdlePeers(parsedCommand.idlePeers));
        break;
      case 'follow_me':
        run(onRecenter);
        break;
      case 'toggle_history':
        run(onToggleHistory);
        break;
      case 'play_history':
        run(onPlayHistory);
        break;
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[800]"
          style={{ backgroundColor: 'rgb(10 11 13 / 0.65)' }}
        />
        <Dialog.Content
          data-testid="command-palette"
          aria-label="Command palette"
          className="signal-solid signal-noise fixed top-[18%] left-1/2 z-[810] w-[calc(100vw-32px)] max-w-[480px] -translate-x-1/2 overflow-hidden rounded-2xl p-0 outline-none"
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <Dialog.Description className="sr-only">
            Jump to a live user, toggle location sharing, or change map controls.
          </Dialog.Description>
          <Command label="Command palette" className="flex flex-col">
            <div
              className="flex items-center gap-2.5 border-b px-4 py-3"
              style={{ borderColor: 'var(--border)' }}
            >
              <Search
                size={16}
                strokeWidth={1.5}
                style={{ color: 'var(--text-muted)' }}
                aria-hidden="true"
              />
              <Command.Input
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder='Try "fly to bob", "show idle", "follow me", "play history"…'
                className="w-full rounded-[6px] bg-transparent px-1 py-0.5 text-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                style={{ color: 'var(--text)', border: 'none' }}
              />
            </div>

            <Command.List className="max-h-[320px] overflow-y-auto p-2">
              <Command.Empty
                className="px-3 py-6 text-center text-[13px]"
                style={{ color: 'var(--text-muted)' }}
              >
                No matching users or actions.
              </Command.Empty>

              {parsedCommand && (
                <Command.Group
                  heading="Quick command"
                  className="px-1 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[var(--text-muted)]"
                >
                  <Command.Item
                    value={query}
                    onSelect={runParsedCommand}
                    data-testid="palette-parsed-command"
                    className="flex cursor-pointer items-center justify-between rounded-[10px] px-2.5 py-2 text-[13px] font-medium normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                    style={{ color: 'var(--text)' }}
                  >
                    <span className="flex items-center gap-2">
                      {parsedCommand.kind === 'show_idle' ? (
                        <Clock
                          size={15}
                          strokeWidth={1.5}
                          style={{ color: 'var(--warn)' }}
                          aria-hidden="true"
                        />
                      ) : (
                        <Sparkles
                          size={15}
                          strokeWidth={1.5}
                          style={{ color: 'var(--accent)' }}
                          aria-hidden="true"
                        />
                      )}
                      <span>{parsedCommand.label}</span>
                    </span>
                    <span
                      className="font-mono-tabular text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Enter
                    </span>
                  </Command.Item>
                </Command.Group>
              )}

              {otherPeers.length > 0 && (
                <Command.Group
                  heading="Live users"
                  className="px-1 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[var(--text-muted)]"
                >
                  {otherPeers.map((peer) => (
                    <Command.Item
                      key={peer.entry.userId}
                      value={`${peer.entry.displayName} ${peer.entry.userId}`}
                      onSelect={() =>
                        run(() => onFlyToPeer(peer.entry.userId, peer.entry.lat, peer.entry.lng))
                      }
                      className="flex cursor-pointer items-center justify-between rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                      style={{ color: 'var(--text)' }}
                    >
                      <span className="flex items-center gap-2">
                        <User size={15} strokeWidth={1.5} aria-hidden="true" />
                        <span>{peer.entry.displayName}</span>
                      </span>
                      <span
                        className="font-mono-tabular text-[11px]"
                        style={{ color: peer.isStale ? 'var(--warn)' : 'var(--text-muted)' }}
                      >
                        {peer.isStale ? 'Idle' : 'Fly to'}
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}

              <Command.Group
                heading="Actions"
                className="px-1 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[var(--text-muted)]"
              >
                <Command.Item
                  onSelect={() => run(onToggleSharing)}
                  className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                  style={{ color: 'var(--text)' }}
                >
                  <Radio size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span>{isSharing ? 'Stop sharing live location' : 'Share live location'}</span>
                </Command.Item>

                {selfLocal && (
                  <Command.Item
                    onSelect={() => run(onRecenter)}
                    className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                    style={{ color: 'var(--text)' }}
                  >
                    <Crosshair size={15} strokeWidth={1.5} aria-hidden="true" />
                    <span>Re-center camera on me</span>
                  </Command.Item>
                )}

                <Command.Item
                  onSelect={() => run(onToggleHistory)}
                  className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                  style={{ color: 'var(--text)' }}
                >
                  <History size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span>{historyVisible ? 'Hide my history trail' : 'Show my history trail'}</span>
                </Command.Item>

                <Command.Item
                  onSelect={() => run(onPlayHistory)}
                  className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                  style={{ color: 'var(--text)' }}
                >
                  <Play size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span>
                    {playbackStatus === 'playing' ? 'Pause history playback' : 'Play history'}
                  </span>
                </Command.Item>

                <Command.Item
                  onSelect={() => run(onToggleTheme)}
                  className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                  style={{ color: 'var(--text)' }}
                >
                  {theme === 'dark' ? (
                    <Sun size={15} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Moon size={15} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  <span>Switch to {theme === 'dark' ? 'light' : 'dark'} theme</span>
                </Command.Item>

                {simulatorEnabled && (
                  <Command.Item
                    onSelect={() => run(onToggleSimulator)}
                    className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-normal normal-case tracking-normal aria-selected:bg-[var(--surface-2)]"
                    style={{ color: 'var(--text)' }}
                  >
                    <Route size={15} strokeWidth={1.5} aria-hidden="true" />
                    <span>
                      {simulatorActive ? 'Stop route simulator' : 'Start route simulator'}
                    </span>
                  </Command.Item>
                )}
              </Command.Group>
            </Command.List>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
