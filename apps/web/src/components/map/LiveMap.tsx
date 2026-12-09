import type { SessionUser } from '@llt/contracts';
import { useEffect } from 'react';
import { MapContainer, useMap } from 'react-leaflet';
import type { HistoryFeature } from '../../api/history.js';
import type { FollowCameraController } from '../../lib/follow-camera.js';
import { DEFAULT_CENTER, DEFAULT_ZOOM } from '../../lib/geo.js';
import type { PlaybackTimeline } from '../../lib/history-playback.js';
import type { ThemeMode } from '../../store/useUiStore.js';
import { HistoryTrailLayer } from './HistoryTrailLayer.js';
import { MarkerLayer } from './MarkerLayer.js';
import { BasemapLayers } from './PreviewMap.js';

function CameraBridge({ cameraRef }: { cameraRef: React.RefObject<FollowCameraController> }) {
  const map = useMap();
  useEffect(() => {
    const controller = cameraRef.current;
    controller.attach(map);
    return () => controller.detach();
  }, [map, cameraRef]);
  return null;
}

export interface LiveMapProps {
  theme: ThemeMode;
  user: SessionUser;
  cameraRef: React.RefObject<FollowCameraController>;
  historyVisible: boolean;
  historyData?: HistoryFeature;
  playbackTimeline: PlaybackTimeline | null;
  playbackOpen: boolean;
}

export function LiveMap({
  theme,
  user,
  cameraRef,
  historyVisible,
  historyData,
  playbackTimeline,
  playbackOpen,
}: LiveMapProps) {
  return (
    <div
      className={`fixed inset-0 z-0 isolate h-[100dvh] w-screen signal-preview-fade ${theme === 'dark' ? 'signal-map-dark' : 'signal-map-light'}`}
      data-testid="live-map-container"
    >
      <MapContainer
        center={[DEFAULT_CENTER[0], DEFAULT_CENTER[1]]}
        zoom={DEFAULT_ZOOM}
        zoomControl={false}
        className="h-full w-full"
        attributionControl={true}
      >
        <BasemapLayers theme={theme} separateLabelPane={true} />
        <CameraBridge cameraRef={cameraRef} />
        <MarkerLayer user={user} cameraRef={cameraRef} />
        <HistoryTrailLayer
          visible={historyVisible}
          data={historyData}
          timeline={playbackTimeline}
          playbackOpen={playbackOpen}
        />
      </MapContainer>
    </div>
  );
}
