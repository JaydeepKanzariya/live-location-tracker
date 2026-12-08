import { AlertCircle, ArrowRight, X } from 'lucide-react';
import { type CSSProperties, useEffect, useState } from 'react';
import { buildLoginUrl, parseLoginErrorFromSearch } from '../../api/auth.js';

export function LoginOverlay() {
  const [loginError, setLoginError] = useState(() =>
    typeof window !== 'undefined' ? parseLoginErrorFromSearch(window.location.search) : null,
  );
  const [tabHidden, setTabHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setTabHidden(document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const dismissError = () => {
    setLoginError(null);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('error');
      window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    }
  };

  const returnTo =
    typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search.replace(/[?&]error=[^&]+/, '')}`
      : '/';

  const loginHref = buildLoginUrl(returnTo || '/');

  return (
    <main
      className="signal-login-dark pointer-events-none fixed inset-0 z-[500] flex items-end justify-start overflow-y-auto p-3 pb-8 sm:items-center sm:p-10 md:p-16"
      aria-label="Sign in"
      data-tab-hidden={tabHidden ? 'true' : undefined}
    >
      {/* Subtle directional vignette on the left so the drifting map remains visible on the right */}
      <div
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'linear-gradient(90deg, rgb(var(--vignette-rgb) / 0.86) 0%, rgb(var(--vignette-rgb) / 0.56) 44%, rgb(var(--vignette-rgb) / 0.16) 100%)',
        }}
        aria-hidden="true"
      />

      <div className="relative w-full max-w-[440px]">
        <div className="signal-login-aura" aria-hidden="true" />
        <section
          className="signal-solid signal-noise signal-login-card signal-login-card-enter pointer-events-auto relative w-full rounded-2xl p-6 sm:p-9"
          data-testid="login-card"
        >
          <div
            className="signal-login-stage mb-5 flex items-center gap-2"
            style={{ '--stage': 0 } as CSSProperties}
          >
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
              aria-hidden="true"
            />
            <span
              className="text-[12px] font-medium uppercase tracking-[0.06em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Signal · Live Location Tracker
            </span>
          </div>

          <h1
            className="signal-login-stage font-display-serif m-0 font-normal leading-[1.02]"
            style={
              {
                '--stage': 1,
                fontSize: 'clamp(2.5rem, 1.5rem + 4.5vw, 4.5rem)',
                letterSpacing: '-0.03em',
                textWrap: 'balance',
                color: 'var(--text)',
              } as CSSProperties
            }
          >
            Watch it <em className="signal-login-headline-em">move.</em>
          </h1>

          <p
            className="signal-login-stage mt-4 text-[14px] leading-relaxed"
            style={{ '--stage': 3, color: 'var(--text-muted)' } as CSSProperties}
          >
            Sign in to share your live position and watch other signed-in users move across the map
            in real time, streamed end to end over Socket.IO and Apache Kafka.
          </p>

          {loginError && (
            <div
              role="alert"
              data-testid="login-error-banner"
              className="mt-5 flex items-start gap-3 rounded-[12px] p-3.5 text-[13px]"
              style={{
                background: 'color-mix(in srgb, var(--bad) 14%, var(--surface-2))',
                border: '1px solid color-mix(in srgb, var(--bad) 45%, var(--border))',
                color: 'var(--text)',
              }}
            >
              <AlertCircle
                size={18}
                strokeWidth={1.5}
                className="mt-0.5 shrink-0"
                style={{ color: 'var(--bad)' }}
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p className="m-0 font-medium">{loginError.title}</p>
                <p className="mt-1 mb-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  {loginError.detail}
                </p>
              </div>
              <button
                type="button"
                onClick={dismissError}
                aria-label="Dismiss sign-in error"
                className="signal-pressable -m-[8px] flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-[8px]">
                  <X size={15} strokeWidth={1.5} aria-hidden="true" />
                </span>
              </button>
            </div>
          )}

          <div className="signal-login-stage-fade mt-7" style={{ '--stage': 4 } as CSSProperties}>
            <a
              href={loginHref}
              data-testid="sign-in-button"
              className="signal-login-cta signal-pressable inline-flex h-[44px] items-center gap-2 rounded-[10px] px-5 text-[14px] font-semibold no-underline"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-ink)',
              }}
            >
              <span>Sign in</span>
              <ArrowRight
                size={16}
                strokeWidth={1.5}
                className="signal-login-cta-arrow"
                aria-hidden="true"
              />
            </a>
            {import.meta.env.DEV && (
              <p
                className="font-mono-tabular mt-3 mb-0 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
                data-testid="dev-demo-accounts-hint"
              >
                Dev demo accounts: alice / alice · bob / bob
              </p>
            )}
          </div>

          <div
            className="signal-login-stage mt-7 border-t pt-5 text-[12px]"
            style={
              {
                '--stage': 5,
                borderColor: 'var(--border)',
                color: 'var(--text-muted)',
              } as CSSProperties
            }
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span>How it works</span>
              <span
                className="font-mono-tabular text-[11px]"
                style={{ color: 'var(--text-muted)' }}
                data-testid="login-pipeline-label"
              >
                Preview · simulated
              </span>
            </div>
            <div
              role="img"
              className="flex flex-wrap items-center gap-2"
              aria-label="Simulated data pipeline: Socket.IO to Kafka to Map"
            >
              <span className="signal-login-pipe-node signal-login-pipe-node-1 font-mono-tabular">
                Socket.IO
              </span>
              <span className="signal-login-pipe-link" aria-hidden="true">
                <span className="signal-login-pipe-track" />
                <span className="signal-login-pipe-packet signal-login-pipe-packet-1" />
              </span>
              <span className="signal-login-pipe-node signal-login-pipe-node-2 font-mono-tabular">
                Kafka
              </span>
              <span className="signal-login-pipe-link" aria-hidden="true">
                <span className="signal-login-pipe-track" />
                <span className="signal-login-pipe-packet signal-login-pipe-packet-2" />
              </span>
              <span className="signal-login-pipe-node signal-login-pipe-node-3 font-mono-tabular">
                Map
              </span>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
