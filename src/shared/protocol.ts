export type DeviceSlot = string;

export type VideoSourceType = 'youtube' | 'gdrive' | 'direct' | 'hls' | 'local';

export interface VideoSource {
  id: string;
  type: VideoSourceType;
  /** Original normalized URL or opaque identifier (never contains access tokens) */
  url?: string;
  /** YouTube 11-char video ID */
  youtubeId?: string;
  /** Google Drive file ID */
  driveFileId?: string;
  /** Display title */
  title: string;
  /** Optional MIME type for direct / local / drive sources */
  mimeType?: string;
  /** Optional file size in bytes (used by local WebRTC chunked fallback) */
  sizeBytes?: number;
  /** Duration hint in seconds when known by sender */
  durationSec?: number;
  /** Slot that loaded/owns this source (critical for local WebRTC streaming) */
  ownerSlot: DeviceSlot;
  /** Whether a Drive file is played via embed preview fallback instead of direct API stream */
  drivePreviewFallback?: boolean;
}

export interface RoomPlaybackState {
  source: VideoSource | null;
  isPlaying: boolean;
  positionSec: number;
  anchorServerTimeMs: number;
  playbackRate: number;
  seq: number;
  updatedBy: DeviceSlot | null;
}

export interface PairingStatusResponse {
  paired: boolean;
  slot: DeviceSlot | null;
  roomLocked: boolean;
  hasActiveCode: boolean;
  codeExpiresAt: number | null;
  connectedSlots: DeviceSlot[];
  roomState: RoomPlaybackState;
}

export interface WebRTCSignalPayload {
  kind: 'offer' | 'answer' | 'ice' | 'request_stream' | 'chunk_seek';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  seekOffsetBytes?: number;
  streamId?: string;
  mode?: 'mediastream' | 'datachannel';
}

export type ClientMessage =
  | { type: 'ping'; clientSentAt: number }
  | { type: 'play'; positionSec: number; baseSeq?: number }
  | { type: 'pause'; positionSec: number; baseSeq?: number }
  | { type: 'seek'; positionSec: number; isPlaying?: boolean; baseSeq?: number }
  | { type: 'set_source'; source: VideoSource | null; startPositionSec?: number; autoPlay?: boolean }
  | { type: 'rate'; playbackRate: number; positionSec: number }
  | { type: 'sync_request' }
  | { type: 'signal'; payload: WebRTCSignalPayload };

export type ServerMessage =
  | {
      type: 'welcome';
      slot: DeviceSlot;
      serverTimeMs: number;
      connectedSlots: DeviceSlot[];
      roomLocked: boolean;
      state: RoomPlaybackState;
    }
  | {
      type: 'pong';
      clientSentAt: number;
      serverTimeMs: number;
    }
  | {
      type: 'state';
      state: RoomPlaybackState;
      serverTimeMs: number;
    }
  | {
      type: 'presence';
      connectedSlots: DeviceSlot[];
      roomLocked: boolean;
    }
  | {
      type: 'signal';
      from: DeviceSlot;
      payload: WebRTCSignalPayload;
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };

export function createEmptyRoomState(nowMs = Date.now()): RoomPlaybackState {
  return {
    source: null,
    isPlaying: false,
    positionSec: 0,
    anchorServerTimeMs: nowMs,
    playbackRate: 1,
    seq: 0,
    updatedBy: null,
  };
}
