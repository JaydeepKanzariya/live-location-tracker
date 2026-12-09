import type { SessionUser } from '@llt/contracts';
import { useState } from 'react';
import { Drawer } from 'vaul';
import { usePresenceStore } from '../../store/usePresenceStore.js';
import { PresencePanelContent, type PresencePanelContentProps } from './PresencePanelContent.js';

export interface MobileBottomSheetProps extends PresencePanelContentProps {
  user: SessionUser;
}

const SNAP_POINTS: (number | string)[] = ['96px', 0.5, 0.9];

/**
 * Phone (< 768 px) draggable bottom sheet built on `vaul` with peek (96 px),
 * half, and full snap points (DESIGN.md §4). Uses `.signal-solid` (never blurred glass).
 */
export default function MobileBottomSheet(props: MobileBottomSheetProps) {
  const [snap, setSnap] = useState<number | string | null>('96px');
  const peers = usePresenceStore((s) => s.peers);
  const isSharing = usePresenceStore((s) => s.isSharing);

  const otherCount = Object.keys(peers).filter((id) => id !== props.user.sub).length;
  const totalLive = otherCount + (isSharing ? 1 : 0);

  return (
    <Drawer.Root
      open={true}
      modal={false}
      dismissible={false}
      snapPoints={SNAP_POINTS}
      activeSnapPoint={snap}
      setActiveSnapPoint={setSnap}
    >
      <Drawer.Portal>
        <Drawer.Content
          data-testid="mobile-bottom-sheet"
          aria-label="Live presence sheet"
          className="signal-solid signal-noise fixed right-0 bottom-0 left-0 z-[380] flex h-[100dvh] flex-col rounded-t-2xl outline-none"
        >
          <div className="flex flex-col items-center pt-2.5 pb-2">
            <div
              className="h-1 w-10 rounded-full"
              style={{ backgroundColor: 'var(--border-2)' }}
              aria-hidden="true"
            />
            <div className="mt-2.5 flex w-full items-center justify-between px-4">
              <Drawer.Title
                className="m-0 text-[12px] font-semibold uppercase tracking-[0.06em]"
                style={{ color: 'var(--text-muted)' }}
              >
                Live presence
              </Drawer.Title>
              <button
                type="button"
                data-testid="mobile-sheet-snap-toggle"
                onClick={() => setSnap((cur) => (cur === '96px' ? 0.5 : '96px'))}
                className="signal-pressable font-mono-tabular flex min-h-[44px] items-center rounded-full px-3.5 text-[12px] font-medium"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                }}
              >
                {totalLive} live · {snap === '96px' ? 'Expand' : 'Peek'}
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-4 pb-6">
            <PresencePanelContent {...props} />
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
