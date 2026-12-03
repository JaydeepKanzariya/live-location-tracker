import type { SessionUser } from '@llt/contracts';
import { ChevronUp, Users } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { initialsFromName, peerRingColor } from '../../lib/geo.js';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { useUiStore } from '../../store/useUiStore.js';
import { PresencePanelContent, type PresencePanelContentProps } from './PresencePanelContent.js';

const HUD_SPRING = { type: 'spring' as const, stiffness: 380, damping: 30 };

export interface AvatarStackPanelProps extends PresencePanelContentProps {
  user: SessionUser;
}

/**
 * Desktop left island (DESIGN.md §4):
 * - Collapsed by default to a small `.signal-glass` avatar stack pill.
 * - Expands on click into a `.signal-solid` floating card (max 60% viewport height,
 *   NEVER a full-height sidebar and NEVER blurred glass on the large card).
 */
export function AvatarStackPanel(props: AvatarStackPanelProps) {
  const { user } = props;
  const peers = usePresenceStore((s) => s.peers);
  const isSharing = usePresenceStore((s) => s.isSharing);
  const theme = useUiStore((s) => s.theme);
  const panelExpanded = useUiStore((s) => s.panelExpanded);
  const togglePanelExpanded = useUiStore((s) => s.togglePanelExpanded);

  const otherPeers = Object.values(peers).filter((p) => p.entry.userId !== user.sub);
  const totalLive = otherPeers.length + (isSharing ? 1 : 0);
  const previewPeers = otherPeers.slice(0, 4);

  return (
    <aside
      aria-label="Live users panel"
      className="pointer-events-none fixed top-18 left-4 z-[350] hidden max-w-[336px] md:block"
    >
      <AnimatePresence mode="wait" initial={false}>
        {!panelExpanded ? (
          <motion.button
            key="collapsed-stack"
            type="button"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={HUD_SPRING}
            onClick={togglePanelExpanded}
            data-testid="avatar-stack-trigger"
            aria-expanded={false}
            className="signal-glass signal-noise signal-pressable pointer-events-auto flex h-11 cursor-pointer items-center gap-2.5 rounded-full pr-3.5 pl-2.5"
          >
            <div className="flex items-center -space-x-2" aria-hidden="true">
              {isSharing && (
                <span
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[11px] font-semibold ring-2 ring-[var(--bg)]"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--accent-ink)',
                  }}
                >
                  {initialsFromName(user.displayName)}
                </span>
              )}
              {previewPeers.map((peer) => (
                <span
                  key={peer.entry.userId}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-semibold ring-2 ring-[var(--bg)]"
                  style={{
                    backgroundColor: 'var(--surface)',
                    border: `2px solid ${peerRingColor(peer.entry.userId, theme)}`,
                    color: 'var(--text)',
                  }}
                >
                  {initialsFromName(peer.entry.displayName)}
                </span>
              ))}
              {totalLive === 0 && (
                <span
                  className="flex h-7 w-7 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: 'var(--surface-2)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <Users size={14} strokeWidth={1.5} aria-hidden="true" />
                </span>
              )}
            </div>

            <span
              className="font-mono-tabular text-[12px] font-medium"
              style={{ color: 'var(--text)' }}
            >
              {totalLive === 0
                ? '0 live'
                : otherPeers.length === 0
                  ? 'Only you'
                  : `+${totalLive} live`}
            </span>
          </motion.button>
        ) : (
          <motion.section
            key="expanded-panel"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.98 }}
            transition={HUD_SPRING}
            data-testid="presence-card"
            className="signal-solid signal-noise pointer-events-auto flex max-h-[60dvh] w-[320px] flex-col rounded-2xl"
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="text-[12px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Live presence
                </span>
                <span
                  className="font-mono-tabular rounded-full px-2 py-0.5 text-[11px]"
                  style={{
                    backgroundColor: 'var(--surface-2)',
                    color: 'var(--text)',
                  }}
                >
                  {totalLive}
                </span>
              </div>
              <button
                type="button"
                onClick={togglePanelExpanded}
                aria-label="Collapse live presence panel"
                data-testid="collapse-presence-card"
                className="signal-pressable flex h-7 w-7 cursor-pointer items-center justify-center rounded-[8px]"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-muted)',
                }}
              >
                <ChevronUp size={15} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            <div className="overflow-y-auto p-3.5">
              <PresencePanelContent {...props} />
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </aside>
  );
}
