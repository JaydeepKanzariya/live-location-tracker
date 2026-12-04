import type { SessionUser } from '@llt/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AUTH_ME_QUERY_KEY } from '../api/auth.js';
import type { FollowCameraController } from '../lib/follow-camera.js';
import { LocationSendScheduler, type AckReaction } from '../lib/location-scheduler.js';
import { createLoopSimulator } from '../lib/simulator.js';
import type { SignalSocketClient } from '../lib/socket.js';
import { usePresenceStore, type SelfLocalFix } from '../store/usePresenceStore.js';
import { useUiStore } from '../store/useUiStore.js';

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
    (reaction: AckReaction) => {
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
          useUiStore.getState().setSimulatorActive(false);
          store.setSharing(false);
          store.setSessionExpired(true);
          void queryClient.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
          break;
      }
    },
    [queryClient, stopWatchers],
  );

  // Initialize scheduler once
  if (!schedulerRef.current) {
    schedulerRef.current = new LocationSendScheduler({
      getSettings: () => usePresenceStore.getState().settings,
      sendUpdate: (payload) => {
        const socket = socketRef.current;
        if (!socket?.connected) return;
        usePresenceStore.getState().recordOwnSend(payload.eventId, Date.now());
        socket.emitLocationUpdate(payload, (ack) => {
          schedulerRef.current?.handleAck(ack);
        });
      },
      onAckReaction: handleAckReaction,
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
      schedulerRef.current?.onPosition(fix);
    },
    [cameraRef],
  );

  const beginRealWatch = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setPermission('unavailable');
      usePresenceStore.getState().setSharing(false);
      return;
    }
    stopWatchers();
    useUiStore.getState().setSimulatorActive(false);
    usePresenceStore.getState().setSharing(true);
    setShowPromptExplainer(false);
    setAcquiringGps(true);
    cameraRef.current.setFollowing(true);
    schedulerRef.current?.start();

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        setPermission('granted');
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

        applyLocalFix({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: accuracy,
          headingDeg: heading,
          speedMps: speed,
          occurredAt: Date.now(),
          source: 'gps',
        });
      },
      (err) => {
        setAcquiringGps(false);
        if (err.code === err.PERMISSION_DENIED) {
          setPermission('denied');
          stopWatchers();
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
  }, [applyLocalFix, cameraRef, stopWatchers]);

  const stopSharing = useCallback(() => {
    stopWatchers();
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
    schedulerRef.current?.flushNow();
  }, []);

  const onSettingsUpdated = useCallback(() => {
    schedulerRef.current?.onSettingsUpdated();
  }, []);

  // Cleanup when user signs out or component unmounts
  useEffect(() => {
    if (!user) {
      stopWatchers();
      schedulerRef.current?.stop();
    }
    return () => {
      stopWatchers();
      schedulerRef.current?.stop();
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
