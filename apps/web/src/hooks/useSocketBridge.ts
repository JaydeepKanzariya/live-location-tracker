import type { SessionUser } from '@llt/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { AUTH_ME_QUERY_KEY } from '../api/auth.js';
import { SignalSocketClient } from '../lib/socket.js';
import { usePresenceStore } from '../store/usePresenceStore.js';

export interface SocketBridgeHandle {
  client: SignalSocketClient | null;
}

/**
 * Manages the single authenticated Socket.IO connection.
 * Security guarantee: NEVER connects while `user` is null (signed out).
 */
export function useSocketBridge(
  user: SessionUser | null,
  onReconnectFlush?: () => void,
  onSettingsUpdated?: () => void,
): React.RefObject<SignalSocketClient | null> {
  const queryClient = useQueryClient();
  const clientRef = useRef<SignalSocketClient | null>(null);
  const hadConnectedOnceRef = useRef(false);
  const onReconnectFlushRef = useRef(onReconnectFlush);
  const onSettingsUpdatedRef = useRef(onSettingsUpdated);
  onReconnectFlushRef.current = onReconnectFlush;
  onSettingsUpdatedRef.current = onSettingsUpdated;

  useEffect(() => {
    const store = usePresenceStore.getState();

    if (!user) {
      hadConnectedOnceRef.current = false;
      clientRef.current?.disconnect();
      clientRef.current = null;
      store.setCurrentUserId(null);
      store.setConnectionState('idle');
      return;
    }

    store.setCurrentUserId(user.sub);
    store.setSessionExpired(false);

    const client = new SignalSocketClient({
      onConnecting: () => {
        usePresenceStore.getState().setConnectionState('connecting');
      },
      onConnected: () => {
        const s = usePresenceStore.getState();
        s.setConnectionState('connected');
        if (hadConnectedOnceRef.current) {
          toast.success('Connection restored');
          s.pushDiagnostic({ kind: 'system', summary: 'Reconnected to gateway' });
          if (s.isSharing) {
            onReconnectFlushRef.current?.();
          }
        } else {
          hadConnectedOnceRef.current = true;
          s.pushDiagnostic({ kind: 'system', summary: 'Connected to gateway' });
        }
      },
      onReconnecting: () => {
        usePresenceStore.getState().setConnectionState('reconnecting');
      },
      onDisconnected: () => {
        usePresenceStore.getState().setConnectionState('offline');
      },
      onSessionReady: (payload) => {
        const s = usePresenceStore.getState();
        s.setSettings(payload.settings);
        s.setCurrentUserId(payload.user.sub);
        s.pushDiagnostic({
          kind: 'system',
          summary: `Session ready (send ${payload.settings.sendIntervalMs / 1000}s / hb ${payload.settings.heartbeatMs / 1000}s)`,
        });
        onSettingsUpdatedRef.current?.();
      },
      onPresenceSnapshot: (entries) => {
        usePresenceStore.getState().applySnapshot(entries, Date.now());
      },
      onLocationBatch: (entries) => {
        usePresenceStore.getState().applyBatch(entries, Date.now());
      },
      onUserOffline: (payload) => {
        const removed = usePresenceStore
          .getState()
          .applyUserOffline(payload.userId, payload.reason, Date.now());
        if (removed && payload.userId !== user.sub) {
          toast(`${removed.entry.displayName} went offline`, {
            duration: 4_000,
          });
        }
      },
      onAuthExpired: () => {
        const s = usePresenceStore.getState();
        s.setConnectionState('offline');
        s.setSharing(false);
        s.setSessionExpired(true);
        s.pushDiagnostic({ kind: 'system', summary: 'Session expired' });
        // Re-check /auth/me once so query cache reflects unauthenticated state.
        void queryClient.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
      },
      onServerDraining: () => {
        const s = usePresenceStore.getState();
        s.setConnectionState('draining');
        s.pushDiagnostic({ kind: 'system', summary: 'Gateway draining — reconnecting quietly' });
      },
      onConnectError: (code, retryDelayMs) => {
        if (code === 'rate_limited') {
          usePresenceStore.getState().pushDiagnostic({
            kind: 'system',
            summary: `Handshake rate limited — retrying in ${(retryDelayMs / 1000).toFixed(1)}s`,
          });
        }
      },
    });

    clientRef.current = client;
    client.connect();

    // Sweep stale peers (25 s fade / 35 s remove via server settings) and 10 s own-echo timeout.
    const sweepInterval = setInterval(() => {
      const { removedUserIds } = usePresenceStore.getState().sweepStale(Date.now());
      for (const id of removedUserIds) {
        if (id !== user.sub) {
          usePresenceStore.getState().pushDiagnostic({
            kind: 'offline',
            summary: 'Peer removed after client stale backstop',
          });
        }
      }
    }, 1_000);

    return () => {
      clearInterval(sweepInterval);
      client.disconnect();
      clientRef.current = null;
    };
  }, [user, queryClient]);

  return clientRef;
}
