import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl } from '../utils/api';
import type { WebRTCSignalPayload } from '../shared/protocol';

const CHUNK_BYTES = 64 * 1024; // 64 KB bounded chunk size for DataChannel fallback
const MAX_BUFFERED_AMOUNT = 512 * 1024; // 512 KB backpressure ceiling

export type P2PState = 'idle' | 'connecting' | 'streaming' | 'receiving' | 'disconnected' | 'error';

export type QualityProfile = 'data-saver' | 'balanced';

interface UseWebRTCStreamOptions {
  enabled: boolean;
  sendSignal: (payload: WebRTCSignalPayload) => void;
  localFile: File | null;
  localVideoEl: HTMLVideoElement | null;
  qualityProfile: QualityProfile;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function useWebRTCStream({
  enabled,
  sendSignal,
  localFile,
  localVideoEl,
  qualityProfile,
}: UseWebRTCStreamOptions) {
  const [p2pState, setP2PState] = useState<P2PState>('idle');
  const [p2pMode, setP2PMode] = useState<'mediastream' | 'datachannel' | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteChunkUrl, setRemoteChunkUrl] = useState<string | null>(null);
  const [p2pError, setP2PError] = useState<string | null>(null);
  const [bitrateKbps, setBitrateKbps] = useState<number | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);
  const sendLoopAbortRef = useRef<boolean>(false);
  const statsTimerRef = useRef<number | null>(null);
  const qualityRef = useRef<QualityProfile>(qualityProfile);
  const localFileRef = useRef<File | null>(localFile);
  const localVideoRef = useRef<HTMLVideoElement | null>(localVideoEl);
  const remoteChunkUrlRef = useRef<string | null>(null);

  qualityRef.current = qualityProfile;
  localFileRef.current = localFile;
  localVideoRef.current = localVideoEl;

  // Fetch optional TURN config once paired (never contains secrets in client code)
  useEffect(() => {
    if (!enabled) return;
    fetch(apiUrl('/api/rtc-config'), { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { iceServers?: RTCIceServer[] } | null) => {
        if (data?.iceServers && data.iceServers.length > 0) {
          iceServersRef.current = data.iceServers;
        }
      })
      .catch(() => {
        // Fallback to public STUN servers
      });
  }, [enabled]);

  const cleanupPeer = useCallback(() => {
    sendLoopAbortRef.current = true;
    if (statsTimerRef.current !== null) {
      window.clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
    if (dataChannelRef.current) {
      try {
        dataChannelRef.current.close();
      } catch {
        // ignore
      }
      dataChannelRef.current = null;
    }
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // ignore
      }
      pcRef.current = null;
    }
    if (remoteChunkUrlRef.current) {
      URL.revokeObjectURL(remoteChunkUrlRef.current);
      remoteChunkUrlRef.current = null;
    }
    setRemoteStream(null);
    setRemoteChunkUrl(null);
    setBitrateKbps(null);
    setP2PMode(null);
    setP2PState('idle');
  }, []);

  const applyAdaptiveBitrate = useCallback(async (pc: RTCPeerConnection, targetBps: number, maxFps: number) => {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = targetBps;
        params.encodings[0].maxFramerate = maxFps;
        params.encodings[0].scaleResolutionDownBy = qualityRef.current === 'data-saver' ? 1.5 : 1.0;
        params.degradationPreference = 'maintain-framerate';
        await sender.setParameters(params);
      } catch {
        // Some browsers disallow dynamic changes on captured tracks
      }
    }
  }, []);

  const startSenderStatsLoop = useCallback(
    (pc: RTCPeerConnection) => {
      let lastBytes = 0;
      let lastTs = 0;
      let currentTargetBps = qualityRef.current === 'data-saver' ? 650_000 : 1_400_000;

      statsTimerRef.current = window.setInterval(async () => {
        if (pc.connectionState !== 'connected') return;
        try {
          const stats = await pc.getStats();
          let bytesSent = 0;
          let ts = 0;
          let packetsLost = 0;
          let rttMs = 0;

          stats.forEach((report) => {
            if (report.type === 'outbound-rtp' && report.kind === 'video') {
              bytesSent += report.bytesSent || 0;
              ts = report.timestamp || ts;
              packetsLost += report.packetsLost || 0;
            }
            if (report.type === 'candidate-pair' && report.state === 'succeeded') {
              if (typeof report.currentRoundTripTime === 'number') {
                rttMs = report.currentRoundTripTime * 1000;
              }
            }
          });

          if (lastTs > 0 && ts > lastTs) {
            const kbps = Math.round(((bytesSent - lastBytes) * 8) / (ts - lastTs));
            setBitrateKbps(kbps);
          }
          lastBytes = bytesSent;
          lastTs = ts;

          // Adapt bitrate down on congested cross-country mobile links
          const ceiling = qualityRef.current === 'data-saver' ? 850_000 : 1_800_000;
          if (rttMs > 300 || packetsLost > 25) {
            currentTargetBps = Math.max(300_000, Math.round(currentTargetBps * 0.78));
            await applyAdaptiveBitrate(pc, currentTargetBps, 20);
          } else if (rttMs < 160 && currentTargetBps < ceiling) {
            currentTargetBps = Math.min(ceiling, Math.round(currentTargetBps * 1.15));
            await applyAdaptiveBitrate(pc, currentTargetBps, qualityRef.current === 'data-saver' ? 24 : 30);
          }
        } catch {
          // ignore transient stats failures
        }
      }, 3000);
    },
    [applyAdaptiveBitrate]
  );

  const createPeerConnection = useCallback(() => {
    cleanupPeer();
    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    pcRef.current = pc;

    pc.onicecandidate = (evt) => {
      if (evt.candidate) {
        sendSignal({ kind: 'ice', candidate: evt.candidate.toJSON() });
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'disconnected' || state === 'failed' || state === 'closed') {
        setP2PState('disconnected');
      } else if (state === 'connecting') {
        setP2PState('connecting');
      }
    };

    pc.ontrack = (evt) => {
      if (evt.streams?.[0]) {
        setRemoteStream(evt.streams[0]);
        setP2PMode('mediastream');
        setP2PState('receiving');
      }
    };

    pc.ondatachannel = (evt) => {
      if (evt.channel.label !== 'video-stream') return;
      const dc = evt.channel;
      dc.binaryType = 'arraybuffer';
      dataChannelRef.current = dc;
      setP2PMode('datachannel');
      setP2PState('receiving');

      // Progressive MediaSource sink with bounded buffer window for chunked fallback
      let mediaSource: MediaSource | null = null;
      let sb: SourceBuffer | null = null;
      const queue: ArrayBuffer[] = [];
      let flushing = false;
      let totalSize = 0;
      let received = 0;
      let fallbackMime = 'video/mp4';
      const fallbackParts: ArrayBuffer[] = [];

      const flush = () => {
        if (!sb || sb.updating || queue.length === 0) return;
        flushing = true;
        const next = queue.shift()!;
        try {
          sb.appendBuffer(next);
        } catch {
          flushing = false;
        }
      };

      dc.onmessage = (m) => {
        if (typeof m.data === 'string') {
          try {
            const meta = JSON.parse(m.data) as { type: string; mimeType?: string; size?: number };
            if (meta.type === 'meta') {
              fallbackMime = meta.mimeType || 'video/mp4';
              totalSize = meta.size || 0;
              const codec =
                fallbackMime.includes('webm') && typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/webm; codecs="vp8,vorbis"')
                  ? 'video/webm; codecs="vp8,vorbis"'
                  : typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E, mp4a.40.2"')
                    ? 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'
                    : null;
              if (codec) {
                mediaSource = new MediaSource();
                const url = URL.createObjectURL(mediaSource);
                remoteChunkUrlRef.current = url;
                setRemoteChunkUrl(url);
                mediaSource.addEventListener('sourceopen', () => {
                  try {
                    sb = mediaSource!.addSourceBuffer(codec);
                    sb.addEventListener('updateend', () => {
                      flushing = false;
                      flush();
                    });
                    flush();
                  } catch {
                    sb = null;
                  }
                });
              }
            } else if (meta.type === 'eof') {
              if (mediaSource && mediaSource.readyState === 'open' && !sb?.updating) {
                try {
                  mediaSource.endOfStream();
                } catch {
                  // ignore
                }
              } else if (!mediaSource && fallbackParts.length > 0) {
                const url = URL.createObjectURL(new Blob(fallbackParts, { type: fallbackMime }));
                remoteChunkUrlRef.current = url;
                setRemoteChunkUrl(url);
              }
            }
          } catch {
            // ignore bad meta
          }
          return;
        }

        if (m.data instanceof ArrayBuffer) {
          received += m.data.byteLength;
          if (mediaSource) {
            queue.push(m.data);
            if (!flushing) flush();
          } else if (totalSize <= 40 * 1024 * 1024 || received <= 40 * 1024 * 1024) {
            fallbackParts.push(m.data);
          }
        }
      };
    };

    return pc;
  }, [cleanupPeer, sendSignal]);

  const pumpFileChunks = useCallback(async (file: File, dc: RTCDataChannel, startOffset = 0) => {
    sendLoopAbortRef.current = false;
    dc.bufferedAmountLowThreshold = MAX_BUFFERED_AMOUNT / 2;

    const sendNext = async () => {
      dc.send(JSON.stringify({ type: 'meta', mimeType: file.type || 'video/mp4', size: file.size }));
      let offset = startOffset;
      while (offset < file.size && !sendLoopAbortRef.current && dc.readyState === 'open') {
        if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
          await new Promise<void>((resolve) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
            setTimeout(resolve, 150);
          });
          continue;
        }
        const slice = file.slice(offset, offset + CHUNK_BYTES);
        const buf = await slice.arrayBuffer();
        if (dc.readyState !== 'open' || sendLoopAbortRef.current) break;
        dc.send(buf);
        offset += buf.byteLength;
      }
      if (dc.readyState === 'open' && !sendLoopAbortRef.current) {
        dc.send(JSON.stringify({ type: 'eof' }));
      }
    };

    await sendNext();
  }, []);

  // Start sending local video over WebRTC when partner requests it
  const startSendingLocalStream = useCallback(async () => {
    const file = localFileRef.current;
    const videoEl = localVideoRef.current;
    if (!file) {
      setP2PError('Select the local file again to resume sharing.');
      return;
    }

    setP2PError(null);
    setP2PState('connecting');
    const pc = createPeerConnection();

    // Primary strategy: MediaStream capture with adaptive data-saver bitrate
    const captureFn =
      videoEl &&
      ((videoEl as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream })
        .captureStream ||
        (videoEl as HTMLVideoElement & { mozCaptureStream?: () => MediaStream }).mozCaptureStream);

    let mode: 'mediastream' | 'datachannel' = 'datachannel';

    if (captureFn && videoEl) {
      try {
        const stream = captureFn.call(videoEl);
        const tracks = stream.getTracks();
        if (tracks.length > 0) {
          for (const track of tracks) {
            pc.addTrack(track, stream);
          }
          mode = 'mediastream';
          setP2PMode('mediastream');
          const initialBps = qualityRef.current === 'data-saver' ? 650_000 : 1_400_000;
          await applyAdaptiveBitrate(pc, initialBps, qualityRef.current === 'data-saver' ? 24 : 30);
          startSenderStatsLoop(pc);
        }
      } catch {
        mode = 'datachannel';
      }
    }

    // Automatic bounded-chunk DataChannel fallback if captureStream isn't supported
    if (mode === 'datachannel') {
      const dc = pc.createDataChannel('video-stream', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dataChannelRef.current = dc;
      setP2PMode('datachannel');
      dc.onopen = () => {
        setP2PState('streaming');
        pumpFileChunks(file, dc, 0).catch(() => {});
      };
    } else {
      setP2PState('streaming');
    }

    const offer = await pc.createOffer({
      offerToReceiveAudio: false,
      offerToReceiveVideo: false,
    });
    await pc.setLocalDescription(offer);
    sendSignal({ kind: 'offer', sdp: pc.localDescription!, mode });
  }, [applyAdaptiveBitrate, createPeerConnection, pumpFileChunks, sendSignal, startSenderStatsLoop]);

  const requestLocalStreamFromPeer = useCallback(() => {
    setP2PError(null);
    setP2PState('connecting');
    sendSignal({ kind: 'request_stream' });
  }, [sendSignal]);

  const handleSignal = useCallback(
    async (payload: WebRTCSignalPayload) => {
      try {
        if (payload.kind === 'request_stream') {
          if (localFileRef.current) {
            await startSendingLocalStream();
          } else {
            setP2PError('Partner requested the local file, but no file is selected on this device.');
          }
          return;
        }

        if (payload.kind === 'offer' && payload.sdp) {
          const pc = createPeerConnection();
          await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendSignal({ kind: 'answer', sdp: pc.localDescription! });
          return;
        }

        if (payload.kind === 'answer' && payload.sdp && pcRef.current) {
          await pcRef.current.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          return;
        }

        if (payload.kind === 'ice' && payload.candidate && pcRef.current) {
          await pcRef.current.addIceCandidate(new RTCIceCandidate(payload.candidate));
          return;
        }
      } catch (err) {
        setP2PError(err instanceof Error ? err.message : 'Peer-to-peer streaming failed.');
        setP2PState('error');
      }
    },
    [createPeerConnection, sendSignal, startSendingLocalStream]
  );

  // Re-apply target bitrate if user toggles Data Saver
  useEffect(() => {
    if (pcRef.current && p2pMode === 'mediastream') {
      const target = qualityProfile === 'data-saver' ? 650_000 : 1_400_000;
      const fps = qualityProfile === 'data-saver' ? 24 : 30;
      applyAdaptiveBitrate(pcRef.current, target, fps).catch(() => {});
    }
  }, [applyAdaptiveBitrate, p2pMode, qualityProfile]);

  useEffect(() => {
    return () => cleanupPeer();
  }, [cleanupPeer]);

  return {
    p2pState,
    p2pMode,
    remoteStream,
    remoteChunkUrl,
    p2pError,
    bitrateKbps,
    handleSignal,
    requestLocalStreamFromPeer,
    startSendingLocalStream,
    cleanupPeer,
  };
}
