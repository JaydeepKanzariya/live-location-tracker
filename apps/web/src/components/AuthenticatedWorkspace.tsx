import type { SessionUser } from '@llt/contracts';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useQueryClient } from '@tanstack/react-query';
import { MotionConfig } from 'motion/react';
import { lazy, Suspense, useCallback, useEffect, useRef } from 'react';
import { Toaster, toast } from 'sonner';
import { AUTH_ME_QUERY_KEY } from '../api/auth.js';
import { useEraseHistory, useLocationHistory } from '../api/history.js';
import { useGeolocationStream } from '../hooks/useGeolocationStream.js';
import {
  getPrefersReducedMotion,
  useIsPhoneViewport,
} from '../hooks/usePrefersReducedMotion.js';
import { useSocketBridge } from '../hooks/useSocketBridge.js';
import { FollowCameraController } from '../lib/follow-camera.js';
import { usePresenceStore } from '../store/usePresenceStore.js';
import { useUiStore } from '../store/useUiStore.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { SessionExpiredModal } from './auth/SessionExpiredModal.js';
import { ActionDock } from './hud/ActionDock.js';
import { AvatarStackPanel } from './hud/AvatarStackPanel.js';
import { StatusIsland } from './hud/StatusIsland.js';
import { LiveMap } from './map/LiveMap.js';

const MobileBottomSheet = lazy(() => import('./hud/MobileBottomSheet.js'));
const CommandPalette = lazy(() => import('./hud/CommandPalette.js'));

const SIMULATOR_ENABLED = import.meta.env.VITE_ENABLE_SIMULATOR !== 'false';

export default function AuthenticatedWorkspace({ user }: { user: SessionUser }) {
  const qc = useQueryClient();
  const isPhone = useIsPhoneViewport();
  const theme = useUiStore((s) => s.theme);
  const toggleTheme = useUiStore((s) => s.toggleTheme);
  const historyVisible = useUiStore((s) => s.historyVisible);
  const toggleHistoryVisible = useUiStore((s) => s.toggleHistoryVisible);
  const commandPaletteOpen = useUiStore((s) => s.commandPaletteOpen);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const setIsFollowing = useUiStore((s) => s.setIsFollowing);
  const setSelectedUserId = useUiStore((s) => s.setSelectedUserId);
  const setPanelExpanded = useUiStore((s) => s.setPanelExpanded);
  const sessionExpired = usePresenceStore((s) => s.sessionExpired);

  const cameraRef = useRef<FollowCameraController | null>(null);
  if (!cameraRef.current) {
    cameraRef.current = new FollowCameraController({
      initialFollowing: true,
      prefersReducedMotion: getPrefersReducedMotion,
      onChange: (following) => setIsFollowing(following),
    });
  }

  const flushRef = useRef<() => void>(() => undefined);
  const settingsRef = useRef<() => void>(() => undefined);

  const socketRef = useSocketBridge(
    user,
    () => flushRef.current(),
    () => settingsRef.current(),
  );

  const geo = useGeolocationStream({
    user,
    socketRef,
    cameraRef: cameraRef as React.RefObject<FollowCameraController>,
  });
  flushRef.current = geo.flushOnReconnect;
  settingsRef.current = geo.onSettingsUpdated;

  useEffect(() => {
    if (geo.showPromptExplainer || geo.permission === 'denied') {
      setPanelExpanded(true);
    }
  }, [geo.showPromptExplainer, geo.permission, setPanelExpanded]);

  const handleApiUnauthorized = useCallback(() => {
    const store = usePresenceStore.getState();
    store.setSharing(false);
    store.setSessionExpired(true);
    void qc.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
  }, [qc]);

  const historyQuery = useLocationHistory({
    enabled: historyVisible && !sessionExpired,
    windowSpec: '30m',
    onUnauthorized: handleApiUnauthorized,
  });

  const eraseMutation = useEraseHistory(handleApiUnauthorized);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!useUiStore.getState().commandPaletteOpen);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setCommandPaletteOpen]);

  const handleFlyToPeer = useCallback(
    (userId: string, lat: number, lng: number) => {
      setSelectedUserId(userId);
      cameraRef.current?.flyToPeer(lat, lng, 16);
    },
    [setSelectedUserId],
  );

  const handleRecenter = useCallback(() => {
    const selfLocal = usePresenceStore.getState().selfLocal;
    if (!selfLocal) return;
    setSelectedUserId(null);
    cameraRef.current?.recenterOnSelf(selfLocal.lat, selfLocal.lng, 16);
  }, [setSelectedUserId]);

  const handleToggleHistory = useCallback(() => {
    const next = !useUiStore.getState().historyVisible;
    toggleHistoryVisible();
    if (next) {
      setPanelExpanded(true);
    }
  }, [setPanelExpanded, toggleHistoryVisible]);

  const handleToggleTheme = useCallback(() => {
    const doc = document as Document & { startViewTransition?: (cb: () => void) => void };
    if (doc.startViewTransition && !getPrefersReducedMotion()) {
      doc.startViewTransition(() => toggleTheme());
    } else {
      toggleTheme();
    }
  }, [toggleTheme]);

  const handleEraseHistory = useCallback(() => {
    eraseMutation.mutate(undefined, {
      onSuccess: (res) => {
        toast.success(
          res.deletedRows === 0
            ? 'History is already clear'
            : `Erased ${res.deletedRows} stored point${res.deletedRows === 1 ? '' : 's'}`,
        );
      },
      onError: () => {
        toast.error('Could not erase location history');
      },
    });
  }, [eraseMutation]);

  const sharedPanelProps = {
    user,
    permission: geo.permission,
    showPromptExplainer: geo.showPromptExplainer,
    onConfirmPrompt: geo.confirmPromptAndStart,
    onDismissPrompt: geo.dismissPromptExplainer,
    onUseSimulator: geo.toggleSimulator,
    onFlyToPeer: handleFlyToPeer,
    onCenterOnSelf: handleRecenter,
    historyVisible,
    historyLoading: historyQuery.isLoading,
    historyError: historyQuery.isError,
    historyData: historyQuery.data,
    onEraseHistory: handleEraseHistory,
    erasingHistory: eraseMutation.isPending,
    simulatorEnabled: SIMULATOR_ENABLED,
  };

  return (
    <MotionConfig reducedMotion="user">
      <Tooltip.Provider delayDuration={300}>
        <ErrorBoundary name="live map">
          <LiveMap
            theme={theme}
            user={user}
            cameraRef={cameraRef as React.RefObject<FollowCameraController>}
            historyVisible={historyVisible}
            historyData={historyQuery.data}
          />
        </ErrorBoundary>

        <ErrorBoundary name="status island">
          <StatusIsland
            user={user}
            acquiringGps={geo.acquiringGps}
            isPhone={isPhone}
            onToggleSharing={geo.toggleSharing}
          />
        </ErrorBoundary>

        <ErrorBoundary name="presence panel">
          {isPhone ? (
            <Suspense fallback={null}>
              <MobileBottomSheet {...sharedPanelProps} />
            </Suspense>
          ) : (
            <AvatarStackPanel {...sharedPanelProps} />
          )}
        </ErrorBoundary>

        <ErrorBoundary name="map controls">
          <ActionDock
            isPhone={isPhone}
            simulatorEnabled={SIMULATOR_ENABLED}
            onRecenter={handleRecenter}
            onToggleSimulator={geo.toggleSimulator}
            onToggleTheme={handleToggleTheme}
            onToggleHistory={handleToggleHistory}
          />
        </ErrorBoundary>

        {commandPaletteOpen && (
          <Suspense fallback={null}>
            <CommandPalette
              user={user}
              open={commandPaletteOpen}
              onOpenChange={setCommandPaletteOpen}
              simulatorEnabled={SIMULATOR_ENABLED}
              onFlyToPeer={handleFlyToPeer}
              onRecenter={handleRecenter}
              onToggleSharing={geo.toggleSharing}
              onToggleHistory={handleToggleHistory}
              onToggleTheme={handleToggleTheme}
              onToggleSimulator={geo.toggleSimulator}
            />
          </Suspense>
        )}

        <SessionExpiredModal open={sessionExpired} />

        <Toaster
          position="bottom-center"
          theme={theme}
          toastOptions={{
            className: 'signal-solid',
            style: {
              background: 'var(--solid-bg)',
              color: 'var(--text)',
              border: '1px solid var(--border)',
              borderRadius: '12px',
              fontFamily: 'var(--font-sans)',
              fontSize: '13px',
            },
          }}
        />
      </Tooltip.Provider>
    </MotionConfig>
  );
}
