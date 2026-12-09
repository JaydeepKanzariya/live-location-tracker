import type { SessionUser } from '@llt/contracts';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useQueryClient } from '@tanstack/react-query';
import { MotionConfig } from 'motion/react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Toaster, toast } from 'sonner';
import { AUTH_ME_QUERY_KEY } from '../api/auth.js';
import {
  DEFAULT_HISTORY_LIMIT,
  useEraseHistory,
  useLocationHistory,
  type HistoryWindowSpec,
} from '../api/history.js';
import { useGeolocationStream } from '../hooks/useGeolocationStream.js';
import { getPrefersReducedMotion, useIsPhoneViewport } from '../hooks/usePrefersReducedMotion.js';
import { useSocketBridge } from '../hooks/useSocketBridge.js';
import { FollowCameraController } from '../lib/follow-camera.js';
import { buildPlaybackTimeline } from '../lib/history-playback.js';
import type { PalettePeerCandidate } from '../lib/palette-commands.js';
import { usePlaybackStore } from '../store/usePlaybackStore.js';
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
const HistoryPlaybackBar = lazy(() => import('./hud/HistoryPlaybackBar.js'));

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
  const playbackOpen = usePlaybackStore((s) => s.open);
  const playbackStatus = usePlaybackStore((s) => s.status);

  const [historyWindow, setHistoryWindow] = useState<HistoryWindowSpec>('30m');
  const [tabHidden, setTabHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const playbackDismissedRef = useRef(false);
  const wasFollowingBeforePlaybackRef = useRef(false);
  const pendingPlayFromCommandRef = useRef(false);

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
    windowSpec: historyWindow,
    onUnauthorized: handleApiUnauthorized,
  });

  const eraseMutation = useEraseHistory(handleApiUnauthorized);

  const playbackTimeline = useMemo(
    () => buildPlaybackTimeline(historyQuery.data),
    [historyQuery.data],
  );

  // Sync playback store lifecycle with history visibility and data (>= 2 points opens paused).
  useEffect(() => {
    if (!historyVisible || sessionExpired) {
      playbackDismissedRef.current = false;
      pendingPlayFromCommandRef.current = false;
      usePlaybackStore.getState().reset();
      return;
    }

    if (!playbackTimeline) {
      usePlaybackStore.getState().close();
      return;
    }

    if (!playbackDismissedRef.current) {
      usePlaybackStore.getState().openPlayback(playbackTimeline.totalPlaybackMs);
      if (pendingPlayFromCommandRef.current) {
        pendingPlayFromCommandRef.current = false;
        usePlaybackStore.getState().play();
      }
    }
  }, [historyVisible, sessionExpired, playbackTimeline]);

  // Suspend follow-me camera while playback is playing and restore afterwards.
  useEffect(() => {
    if (playbackStatus === 'playing') {
      wasFollowingBeforePlaybackRef.current = cameraRef.current?.isFollowing ?? false;
      cameraRef.current?.release();
    } else if (wasFollowingBeforePlaybackRef.current) {
      wasFollowingBeforePlaybackRef.current = false;
      if (usePresenceStore.getState().isSharing) {
        cameraRef.current?.setFollowing(true);
      }
    }
  }, [playbackStatus]);

  // Pause playback & continuous live-map CSS animations when the tab becomes hidden,
  // and reset playback on sign-out / unmount.
  useEffect(() => {
    const onVisibility = () => {
      setTabHidden(document.hidden);
      if (document.hidden) {
        usePlaybackStore.getState().pause();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      usePlaybackStore.getState().reset();
    };
  }, []);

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
    if (!selfLocal) {
      toast.info('Start sharing your location to follow your position.');
      return;
    }
    setSelectedUserId(null);
    cameraRef.current?.recenterOnSelf(selfLocal.lat, selfLocal.lng, 16);
  }, [setSelectedUserId]);

  const handleShowIdlePeers = useCallback(
    (idlePeers: PalettePeerCandidate[]) => {
      setPanelExpanded(true);
      if (idlePeers.length === 0) {
        toast.info('No idle users on the map right now.');
        return;
      }
      const first = idlePeers[0]!;
      handleFlyToPeer(first.userId, first.lat, first.lng);
      toast.info(
        idlePeers.length === 1
          ? `${first.displayName} is idle`
          : `${idlePeers.length} idle users — centered on ${first.displayName}`,
      );
    },
    [handleFlyToPeer, setPanelExpanded],
  );

  const handleToggleHistory = useCallback(() => {
    const next = !useUiStore.getState().historyVisible;
    playbackDismissedRef.current = false;
    toggleHistoryVisible();
    if (next) {
      setPanelExpanded(true);
    } else {
      usePlaybackStore.getState().reset();
    }
  }, [setPanelExpanded, toggleHistoryVisible]);

  const handleChangeHistoryWindow = useCallback((nextWindow: HistoryWindowSpec) => {
    setHistoryWindow(nextWindow);
    playbackDismissedRef.current = false;
    usePlaybackStore.getState().reset();
  }, []);

  const handleOpenPlayback = useCallback(() => {
    playbackDismissedRef.current = false;
    if (playbackTimeline) {
      usePlaybackStore.getState().openPlayback(playbackTimeline.totalPlaybackMs);
    }
  }, [playbackTimeline]);

  const handleClosePlayback = useCallback(() => {
    playbackDismissedRef.current = true;
    usePlaybackStore.getState().close();
  }, []);

  const handlePlayHistoryCommand = useCallback(() => {
    const pb = usePlaybackStore.getState();
    if (pb.status === 'playing') {
      pb.pause();
      return;
    }
    playbackDismissedRef.current = false;
    if (!useUiStore.getState().historyVisible) {
      pendingPlayFromCommandRef.current = true;
      useUiStore.getState().setHistoryVisible(true);
      setPanelExpanded(true);
      return;
    }
    if (playbackTimeline) {
      pb.openPlayback(playbackTimeline.totalPlaybackMs);
      pb.play();
    } else {
      toast.info('At least 2 stored history points are needed to replay.');
    }
  }, [playbackTimeline, setPanelExpanded]);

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
        usePlaybackStore.getState().reset();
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

  const truncatedCap =
    historyQuery.data && historyQuery.data.properties.count >= DEFAULT_HISTORY_LIMIT
      ? DEFAULT_HISTORY_LIMIT
      : null;

  const playbackBarElement =
    historyVisible && playbackOpen && playbackTimeline ? (
      <Suspense fallback={null}>
        <HistoryPlaybackBar
          timeline={playbackTimeline}
          variant={isPhone ? 'mobile' : 'desktop'}
          truncatedCap={truncatedCap}
          onClose={handleClosePlayback}
        />
      </Suspense>
    ) : null;

  const sharedPanelProps = {
    user,
    isPhone,
    permission: geo.permission,
    showPromptExplainer: geo.showPromptExplainer,
    onConfirmPrompt: geo.confirmPromptAndStart,
    onDismissPrompt: geo.dismissPromptExplainer,
    onUseSimulator: geo.toggleSimulator,
    onFlyToPeer: handleFlyToPeer,
    onCenterOnSelf: handleRecenter,
    historyVisible,
    historyWindow,
    onChangeHistoryWindow: handleChangeHistoryWindow,
    historyLoading: historyQuery.isLoading,
    historyError: historyQuery.isError,
    historyData: historyQuery.data,
    onOpenPlayback: handleOpenPlayback,
    playbackOpen,
    mobilePlaybackSlot: isPhone ? playbackBarElement : null,
    onEraseHistory: handleEraseHistory,
    erasingHistory: eraseMutation.isPending,
    simulatorEnabled: SIMULATOR_ENABLED,
  };

  return (
    <MotionConfig reducedMotion="user">
      <div data-tab-hidden={tabHidden ? 'true' : undefined}>
        <Tooltip.Provider delayDuration={300}>
          <ErrorBoundary name="live map">
            <LiveMap
              theme={theme}
              user={user}
              cameraRef={cameraRef as React.RefObject<FollowCameraController>}
              historyVisible={historyVisible}
              historyData={historyQuery.data}
              playbackTimeline={playbackTimeline}
              playbackOpen={playbackOpen}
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
              playbackSlot={!isPhone ? playbackBarElement : null}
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
                onShowIdlePeers={handleShowIdlePeers}
                onRecenter={handleRecenter}
                onToggleSharing={geo.toggleSharing}
                onToggleHistory={handleToggleHistory}
                onPlayHistory={handlePlayHistoryCommand}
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
      </div>
    </MotionConfig>
  );
}
