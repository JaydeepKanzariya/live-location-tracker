import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, Suspense, useEffect } from 'react';
import { HttpStatusError, useMe } from './api/auth.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { LoginOverlay } from './components/auth/LoginOverlay.js';
import { PreviewMap } from './components/map/PreviewMap.js';
import { usePresenceStore } from './store/usePresenceStore.js';
import { useUiStore } from './store/useUiStore.js';

const AuthenticatedWorkspace = lazy(() => import('./components/AuthenticatedWorkspace.js'));
const SessionExpiredModal = lazy(() =>
  import('./components/auth/SessionExpiredModal.js').then((m) => ({
    default: m.SessionExpiredModal,
  })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
    },
  },
});

function SignalShell() {
  const theme = useUiStore((s) => s.theme);
  const sessionExpired = usePresenceStore((s) => s.sessionExpired);
  const { data: user, isLoading, isError, error, refetch } = useMe();

  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
  }, [theme]);

  // If the user was previously signed in and `auth:expired` invalidated `/auth/me` -> 401,
  // keep the expired modal visible over the map instead of silently flashing the landing gate.
  if (!isLoading && !user && sessionExpired) {
    return (
      <>
        <PreviewMap theme={theme} />
        <Suspense fallback={null}>
          <SessionExpiredModal open={true} />
        </Suspense>
      </>
    );
  }

  if (isLoading) {
    return (
      <main
        className="flex h-[100dvh] w-screen items-center justify-center"
        style={{ backgroundColor: 'var(--bg)' }}
        aria-busy="true"
        aria-label="Checking session"
      >
        <div className="signal-solid flex items-center gap-3 rounded-full px-5 py-3">
          <span
            className="signal-dot-breathe inline-block h-2 w-2 rounded-full"
            style={{ backgroundColor: 'var(--accent)' }}
            aria-hidden="true"
          />
          <span className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>
            Checking session…
          </span>
        </div>
      </main>
    );
  }

  if (isError) {
    const isRateLimited = error instanceof HttpStatusError && error.status === 429;
    return (
      <main
        className="flex h-[100dvh] w-screen items-center justify-center p-4"
        style={{ backgroundColor: 'var(--bg)' }}
      >
        <section
          className="signal-solid max-w-[380px] rounded-2xl p-6"
          data-testid={isRateLimited ? 'auth-rate-limited-card' : 'gateway-unreachable-card'}
        >
          <h1 className="m-0 text-[16px] font-semibold" style={{ color: 'var(--text)' }}>
            {isRateLimited ? 'Too many attempts' : 'Gateway unreachable'}
          </h1>
          <p className="mt-2 mb-0 text-[13px]" style={{ color: 'var(--text-muted)' }}>
            {isRateLimited
              ? 'Too many authentication checks from this network. Wait a moment and try again.'
              : 'Could not verify your session with the server. Check that the gateway is running and try again.'}
          </p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="signal-pressable mt-4 rounded-[10px] px-4 py-2 text-[13px] font-semibold"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--accent-ink)',
            }}
          >
            Retry
          </button>
        </section>
      </main>
    );
  }

  if (!user) {
    return (
      <>
        <ErrorBoundary name="preview map">
          <PreviewMap theme="dark" />
        </ErrorBoundary>
        <LoginOverlay />
      </>
    );
  }

  return (
    <Suspense
      fallback={
        <main
          className="flex h-[100dvh] w-screen items-center justify-center"
          style={{ backgroundColor: 'var(--bg)' }}
          aria-busy="true"
        >
          <div className="signal-solid flex items-center gap-3 rounded-full px-5 py-3">
            <span
              className="signal-dot-breathe inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
              aria-hidden="true"
            />
            <span className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>
              Loading live map…
            </span>
          </div>
        </main>
      }
    >
      <AuthenticatedWorkspace user={user} />
    </Suspense>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <SignalShell />
    </QueryClientProvider>
  );
}
