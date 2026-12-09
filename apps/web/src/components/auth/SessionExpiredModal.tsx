import * as Dialog from '@radix-ui/react-dialog';
import { LogIn, ShieldAlert } from 'lucide-react';
import { buildLoginUrl } from '../../api/auth.js';

export interface SessionExpiredModalProps {
  open: boolean;
}

export function SessionExpiredModal({ open }: SessionExpiredModalProps) {
  const returnTo =
    typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : '/';
  const loginHref = buildLoginUrl(returnTo || '/');

  return (
    <Dialog.Root open={open}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[900]"
          style={{ backgroundColor: 'rgb(10 11 13 / 0.72)' }}
        />
        <Dialog.Content
          data-testid="session-expired-modal"
          onEscapeKeyDown={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => e.preventDefault()}
          className="signal-solid signal-noise fixed top-1/2 left-1/2 z-[910] w-[calc(100vw-32px)] max-w-[400px] -translate-x-1/2 -translate-y-1/2 rounded-2xl p-6 outline-none"
        >
          <div className="flex items-start gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px]"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--warn) 16%, var(--surface-2))',
                color: 'var(--warn)',
              }}
              aria-hidden="true"
            >
              <ShieldAlert size={20} strokeWidth={1.5} />
            </div>
            <div className="min-w-0 flex-1">
              <Dialog.Title
                className="m-0 text-[16px] font-semibold"
                style={{ color: 'var(--text)' }}
              >
                Session expired
              </Dialog.Title>
              <Dialog.Description
                className="mt-1.5 mb-0 text-[13px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                Your authentication session has ended. Sign in again to reconnect and return to this
                map view.
              </Dialog.Description>
            </div>
          </div>

          <div className="mt-6 flex justify-end">
            <a
              href={loginHref}
              data-testid="session-expired-signin"
              className="signal-pressable inline-flex h-10 items-center gap-2 rounded-[10px] px-4 text-[13px] font-semibold no-underline"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-ink)',
              }}
            >
              <LogIn size={16} strokeWidth={1.5} aria-hidden="true" />
              <span>Sign in again</span>
            </a>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
