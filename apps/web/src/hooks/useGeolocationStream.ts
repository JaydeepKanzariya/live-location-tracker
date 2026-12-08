import type { SessionUser } from '@llt/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AUTH_ME_QUERY_KEY } from '../api/auth.js';
import type { FollowCameraController } from '../lib/follow-camera.js';
import { LocationSendScheduler, type AckReaction } from '../lib/location-scheduler.js';
import { createLoopSimulator } from '../lib/simulator.js';
import type { SignalSocketClient } from '../lib/socket.js';
import { VisibilityResumeController } from '../lib/visibility-resume.js';
import { usePresenceStore, type SelfLocalFix } from '../store/usePresenceStore.js';
import { useUiStore } from '../store/useUiStore.js';

function positionToSelfLocalFix(pos: GeolocationPosition): SelfLocalFix {
  const heading =
    typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading)
      ? pos.coords.heading
      : null;
  const speed =
    typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed)
      ? Math.max(0, pos.coords.speed)
      : null;
  const accuracy =
    typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
      ? Math.max(0, pos.coords.accuracy)
      : null;

  return {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracyM: accuracy,
    headingDeg: heading,
    speedMps: speed,
    occurredAt: Date.now(),
    source: 'gps',
  };
}

export type GeoPermissionState =
  'unknown' | 'prompt' | 'granted' | 'denied' | 'unavailable' | 'timeout';

export interface GeolocationStreamController {
  permission: GeoPermissionState;
  showPromptExplainer: boolean;
  acquiringGps: boolean;
  startSharing: () => void;
  confirmPromptAndStart: () => void;
  dismissPromptExplainer: () => void;
  stopSharing: () => void;
  toggleSharing: () => void;
  toggleSimulator: () => void;
  flushOnReconnect: () => void;
  onSettingsUpdated: () => void;
}

export function useGeolocationStream(params: {
  user: SessionUser | null;
  socketRef: React.RefObject<SignalSocketClient | null>;
  cameraRef: React.RefObject<FollowCameraController>;
}): GeolocationStreamController {
  const { user, socketRef, cameraRef } = params;
  const queryClient = useQueryClient();

  const [permission, setPermission] = useState<GeoPermissionState>('unknown');
  const [showPromptExplainer, setShowPromptExplainer] = useState(false);
  const [acquiringGps, setAcquiringGps] = useState(false);

  const watchIdRef = useRef<number | null>(null);
  const simTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const schedulerRef = useRef<LocationSendScheduler | null>(null);
  const visibilityResumeRef = useRef<VisibilityResumeController | null>(null);
  const restartWatchRef = useRef<() => void>(() => undefined);

  const stopWatchers = useCallback(() => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (simTimerRef.current !== null) {
      clearInterval(simTimerRef.current);
      simTimerRef.current = null;
    }
    setAcquiringGps(false);
  }, []);

  const handleAckReaction = useCallback(
    (reaction: AckReaction, eventId?: string) => {
      const store = usePresenceStore.getState();
      switch (reaction.kind) {
        case 'accepted':
          store.recordOwnAck({ partition: reaction.partition, offset: reaction.offset });
          break;
        case 'duplicate':
          store.recordOwnAck({ duplicate: true });
          break;
        case 'rate_limited':
          if (reaction.message) toast.warning(reaction.message);
          store.pushDiagnostic({ kind: 'system', summary: reaction.message ?? 'Rate limited' });
          break;
        case 'invalid_payload':
          if (reaction.message) toast.error(reaction.message);
          store.pushDiagnostic({ kind: 'system', summary: reaction.message ?? 'Invalid payload' });
          break;
        case 'unavailable':
          if (reaction.message) toast.warning(reaction.message);
          store.pushDiagnostic({
            kind: 'system',
            summary: reaction.message ?? 'Pipeline unavailable',
          });
          break;
        case 'session_expired':
          stopWatchers();
          visibilityResumeRef.current?.reset();
          useUiStore.getState().setSimulatorActive(false);
          store.setSharing(false);
          store.setSessionExpired(true);
          void queryClient.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
          break;
      }
      if (eventId) {
        visibilityResumeRef.current?.onAck(eventId, reaction);
      }
    },
    [queryClient, stopWatchers],
  );

  // Initialize scheduler once (worker is lazily created only when sharing starts)
  if (!schedulerRef.current) {
    schedulerRef.current = new LocationSendScheduler({
      getSettings: () => usePresenceStore.getState().settings,
      sendUpdate: (payload) => {
        const socket = socketRef.current;
        if (!socket?.connected) return;
        usePresenceStore.getState().recordOwnSend(payload.eventId, Date.now());
        socket.emitLocationUpdate(payload, (ack) => {
          schedulerRef.current?.handleAck(ack, payload.eventId);
        });
      },
      onAckReaction: handleAckReaction,
    });
  }

  // Initialize visibility/bfcache resume controller once
  if (!visibilityResumeRef.current) {
    visibilityResumeRef.current = new VisibilityResumeController({
      isSharing: () => usePresenceStore.getState().isSharing,
      isSimulatorActive: () => useUiStore.getState().simulatorActive,
      isSocketConnected: () => Boolean(socketRef.current?.connected),
      isHeartbeatOverdue: (nowMs) => schedulerRef.current?.isHeartbeatOverdue(nowMs) ?? false,
      getLastAckedAt: () =>
        schedulerRef.current?.getLastAckedAt() ?? usePresenceStore.getState().selfEcho.lastAckedAt,
      getStaleFadeMs: () => usePresenceStore.getState().settings.staleFadeMs,
      requestFreshPosition: (onSuccess, onError, timeoutMs) => {
        if (typeof navigator === 'undefined' || !navigator.geolocation) {
          onError();
          return;
        }
        navigator.geolocation.getCurrentPosition(
          (pos) => onSuccess(positionToSelfLocalFix(pos)),
          () => onError(),
          {
            enableHighAccuracy: true,
            maximumAge: 0,
            timeout: timeoutMs,
          },
        );
      },
      restartWatch: () => restartWatchRef.current(),
      applyAndSendFreshFix: (fix, forceIfOverdue) => {
        setAcquiringGps(false);
        usePresenceStore.getState().setSelfLocal(fix);
        cameraRef.current.followFix(fix.lat, fix.lng);
        return schedulerRef.current?.sendPositionOnReturn(fix, forceIfOverdue) ?? null;
      },
      sendFallbackHeartbeat: () => schedulerRef.current?.sendHeartbeatIfOverdue() ?? null,
      onBackgroundGapRecovered: () => {
        toast.info('Sharing paused while the app was in the background, now live again', {
          duration: 5_000,
        });
        usePresenceStore.getState().pushDiagnostic({
          kind: 'system',
          summary: 'Recovered from background pause — live again',
        });
      },
    });
  }

  // Probe Permissions API when signed in
  useEffect(() => {
    if (!user) return;
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      setPermission('unavailable');
      return;
    }
    let cancelled = false;
    let permStatus: PermissionStatus | null = null;
    const onChange = () => {
      if (cancelled || !permStatus) return;
      if (
        permStatus.state === 'granted' ||
        permStatus.state === 'denied' ||
        permStatus.state === 'prompt'
      ) {
        setPermission(permStatus.state);
      }
    };

    if (navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'geolocation' })
        .then((status) => {
          if (cancelled) return;
          permStatus = status;
          onChange();
          status.addEventListener('change', onChange);
        })
        .catch(() => {
          if (!cancelled) setPermission('prompt');
        });
    } else {
      setPermission('prompt');
    }

    return () => {
      cancelled = true;
      permStatus?.removeEventListener('change', onChange);
    };
  }, [user]);

  const applyLocalFix = useCallback(
    (fix: SelfLocalFix) => {
      setAcquiringGps(false);
      usePresenceStore.getState().setSelfLocal(fix);
      cameraRef.current.followFix(fix.lat, fix.lng);
      const sentEventId = schedulerRef.current?.onPosition(fix) ?? null;
      if (sentEventId) {
        visibilityResumeRef.current?.onWatchPositionSent(sentEventId);
      }
    },
    [cameraRef],
  );

  const attachGeoWatch = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        setPermission('granted');
        applyLocalFix(positionToSelfLocalFix(pos));
      },
      (err) => {
        setAcquiringGps(false);
        if (err.code === err.PERMISSION_DENIED) {
          setPermission('denied');
          stopWatchers();
          visibilityResumeRef.current?.reset();
          schedulerRef.current?.stop();
          usePresenceStore.getState().setSharing(false);
          useUiStore.getState().setPanelExpanded(true);
          useUiStore.getState().setPermissionCardDismissed(false);
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          setPermission('unavailable');
          useUiStore.getState().setPanelExpanded(true);
        } else if (err.code === err.TIMEOUT) {
          setPermission('timeout');
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 2_000,
        timeout: 15_000,
      },
    );
  }, [applyLocalFix, stopWatchers]);

  restartWatchRef.current = attachGeoWatch;

  const beginRealWatch = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setPermission('unavailable');
      usePresenceStore.getState().setSharing(false);
      return;
    }
    stopWatchers();
    visibilityResumeRef.current?.reset();
    useUiStore.getState().setSimulatorActive(false);
    usePresenceStore.getState().setSharing(true);
    setShowPromptExplainer(false);
    setAcquiringGps(true);
    cameraRef.current.setFollowing(true);
    schedulerRef.current?.start();
    attachGeoWatch();
  }, [attachGeoWatch, cameraRef, stopWatchers]);

  const stopSharing = useCallback(() => {
    stopWatchers();
    visibilityResumeRef.current?.reset();
    schedulerRef.current?.stop();
    useUiStore.getState().setSimulatorActive(false);
    setShowPromptExplainer(false);
    const wasSharing = usePresenceStore.getState().isSharing;
    usePresenceStore.getState().setSharing(false);
    if (wasSharing) {
      socketRef.current?.emitSharingStop();
    }
  }, [socketRef, stopWatchers]);

  const startSharing = useCallback(() => {
    if (!user) return;
    if (permission === 'denied') {
      useUiStore.getState().setPanelExpanded(true);
      useUiStore.getState().setPermissionCardDismissed(false);
      return;
    }
    if (permission === 'unavailable') {
      useUiStore.getState().setPanelExpanded(true);
      return;
    }
    if (permission === 'prompt') {
      setShowPromptExplainer(true);
      return;
    }
    beginRealWatch();
  }, [beginRealWatch, permission, user]);

  const startSimulator = useCallback(() => {
    if (!user) return;
    // Capture last known self position BEFORE stopWatchers/setSharing so switching from
    // real GPS starts right where the user already is (never tripping the 300 m/s check).
    const pState = usePresenceStore.getState();
    const lastSelf = pState.selfLocal ?? pState.peers[user.sub]?.entry ?? null;

    stopWatchers();
    visibilityResumeRef.current?.reset();
    setShowPromptExplainer(false);
    useUiStore.getState().setSimulatorActive(true);
    usePresenceStore.getState().setSharing(true);
    cameraRef.current.setFollowing(true);
    schedulerRef.current?.start();

    const sim = createLoopSimulator(
      lastSelf ? { startLat: lastSelf.lat, startLng: lastSelf.lng } : undefined,
    );
    applyLocalFix(sim.nextFix(Date.now()));
    const intervalMs = Math.max(usePresenceStore.getState().settings.sendIntervalMs, 1_500);
    simTimerRef.current = setInterval(() => {
      applyLocalFix(sim.nextFix(Date.now()));
    }, intervalMs);
  }, [applyLocalFix, cameraRef, stopWatchers, user]);

  const toggleSharing = useCallback(() => {
    if (usePresenceStore.getState().isSharing) {
      stopSharing();
    } else {
      startSharing();
    }
  }, [startSharing, stopSharing]);

  const toggleSimulator = useCallback(() => {
    if (useUiStore.getState().simulatorActive) {
      stopSharing();
    } else {
      startSimulator();
    }
  }, [startSimulator, stopSharing]);

  const flushOnReconnect = useCallback(() => {
    visibilityResumeRef.current?.onSocketConnected();
  }, []);

  const onSettingsUpdated = useCallback(() => {
    schedulerRef.current?.onSettingsUpdated();
  }, []);

  // Catch up on foreground return (`visibilitychange` -> visible and bfcache `pageshow`)
  useEffect(() => {
    if (!user || typeof document === 'undefined' || typeof window === 'undefined') return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        visibilityResumeRef.current?.onVisible();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        visibilityResumeRef.current?.onVisible();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [user]);

  // Cleanup when user signs out or component unmounts (terminates heartbeat worker)
  useEffect(() => {
    if (!user) {
      stopWatchers();
      visibilityResumeRef.current?.reset();
      schedulerRef.current?.dispose();
    }
    return () => {
      stopWatchers();
      visibilityResumeRef.current?.reset();
      schedulerRef.current?.dispose();
    };
  }, [user, stopWatchers]);

  return {
    permission,
    showPromptExplainer,
    acquiringGps,
    startSharing,
    confirmPromptAndStart: beginRealWatch,
    dismissPromptExplainer: () => setShowPromptExplainer(false),
    stopSharing,
    toggleSharing,
    toggleSimulator,
    flushOnReconnect,
    onSettingsUpdated,
  };
}
