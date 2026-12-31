import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import Hls from 'hls.js';
import type { DeviceSlot, RoomPlaybackState } from '../shared/protocol';
import { computeDriftCorrection, getExpectedPositionSec } from '../utils/syncEngine';
import { createDriveProgressiveStream, type DriveStreamController } from '../services/driveStreamer';
import type { P2PState } from '../hooks/useWebRTCStream';

export interface VideoStageHandle {
  getCurrentTime: () => number;
  getDuration: () => number;
  isActuallyPlaying: () => boolean;
  seekTo: (sec: number, fromRemote?: boolean) => void;
  play: (fromRemote?: boolean) => Promise<void>;
  pause: (fromRemote?: boolean) => void;
  getVideoElement: () => HTMLVideoElement | null;
}

interface VideoStageProps {
  roomState: RoomPlaybackState;
  mySlot: DeviceSlot | null;
  getEstimatedServerNowMs: () => number;
  driveAccessToken: string | null;
  onOpenDriveModal: () => void;
  localFileUrl: string | null;
  remoteStream: MediaStream | null;
  remoteChunkUrl: string | null;
  p2pState: P2PState;
  p2pError: string | null;
  partnerOnline: boolean;
  onRequestLocalStream: () => void;
  onSelectLocalFile: () => void;
  onLocalError: (message: string | null) => void;
  onUserPlay: (positionSec: number) => void;
  onUserPause: (positionSec: number) => void;
  onUserSeek: (positionSec: number) => void;
}

declare global {
  interface Window {
    YT?: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<void> | null = null;
function loadYouTubeIframeApi(): Promise<void> {
  if (window.YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

function getYouTubeErrorMessage(code: number): string {
  switch (code) {
    case 101:
    case 150:
      return 'This YouTube video cannot be embedded because the owner disabled external playback.';
    case 100:
      return 'This YouTube video was removed or marked private.';
    case 2:
      return 'Invalid YouTube video ID.';
    case 5:
      return 'This YouTube video could not be played in the HTML5 player.';
    default:
      return 'YouTube playback error. Try another video link.';
  }
}

export const VideoStage = forwardRef<VideoStageHandle, VideoStageProps>(function VideoStage(
  {
    roomState,
    mySlot,
    getEstimatedServerNowMs,
    driveAccessToken,
    onOpenDriveModal,
    localFileUrl,
    remoteStream,
    remoteChunkUrl,
    p2pState,
    p2pError,
    partnerOnline,
    onRequestLocalStream,
    onSelectLocalFile,
    onLocalError,
    onUserPlay,
    onUserPause,
    onUserSeek,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<any>(null);
  const ytReadyRef = useRef<boolean>(false);
  const hlsRef = useRef<Hls | null>(null);
  const driveStreamRef = useRef<DriveStreamController | null>(null);
  const suppressEchoUntilRef = useRef<number>(0);
  const pendingSeekRef = useRef<{ targetSec: number; expiresAtMs: number } | null>(null);
  const onUserPlayRef = useRef(onUserPlay);
  const onUserPauseRef = useRef(onUserPause);
  const onUserSeekRef = useRef(onUserSeek);

  onUserPlayRef.current = onUserPlay;
  onUserPauseRef.current = onUserPause;
  onUserSeekRef.current = onUserSeek;

  const [driveUrl, setDriveUrl] = useState<string | null>(null);
  const [drivePreviewMode, setDrivePreviewMode] = useState<boolean>(false);
  const [driveLoading, setDriveLoading] = useState<boolean>(false);
  const [driveNotice, setDriveNotice] = useState<string | null>(null);
  const [ytReady, setYtReady] = useState<boolean>(false);
  const [ytError, setYtError] = useState<string | null>(null);
  const [directError, setDirectError] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState<boolean>(false);

  const source = roomState.source;
  const isLocalOwner = Boolean(source?.type === 'local' && mySlot && source.ownerSlot === mySlot);

  const roomStateRef = useRef(roomState);
  roomStateRef.current = roomState;

  const suppressEcho = (ms = 900) => {
    suppressEchoUntilRef.current = Date.now() + ms;
  };

  const isEchoSuppressed = () => Date.now() < suppressEchoUntilRef.current;

  const getActiveTime = () => {
    const pending = pendingSeekRef.current;
    if (pending && Date.now() < pending.expiresAtMs) {
      return pending.targetSec;
    }
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.getCurrentTime) {
      return Number(ytPlayerRef.current.getCurrentTime()) || 0;
    }
    return videoRef.current?.currentTime || 0;
  };

  const getActiveDuration = () => {
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.getDuration) {
      return Number(ytPlayerRef.current.getDuration()) || 0;
    }
    const d = videoRef.current?.duration || 0;
    return Number.isFinite(d) ? d : activeSource?.durationSec || 0;
  };

  const getIsActuallyPlaying = () => {
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.getPlayerState) {
      const pState = ytPlayerRef.current.getPlayerState();
      return pState === 1 || pState === 3;
    }
    if (videoRef.current) {
      return !videoRef.current.paused && !videoRef.current.ended;
    }
    return false;
  };

  const applySeek = (sec: number, fromRemote = false) => {
    const safe = Math.max(0, sec);
    pendingSeekRef.current = { targetSec: safe, expiresAtMs: Date.now() + 1200 };
    if (fromRemote) suppressEcho(1100);
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.seekTo) {
      ytPlayerRef.current.seekTo(safe, true);
      return;
    }
    if (videoRef.current) {
      try {
        videoRef.current.currentTime = safe;
      } catch {
        // Ignore seek before metadata loaded
      }
    }
  };

  const applyPlay = async (fromRemote = false) => {
    setAutoplayBlocked(false);
    if (fromRemote) suppressEcho(900);
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.playVideo) {
      ytPlayerRef.current.playVideo();
      return;
    }
    if (videoRef.current) {
      try {
        await videoRef.current.play();
      } catch {
        setAutoplayBlocked(true);
      }
    }
  };

  const applyPause = (fromRemote = false) => {
    if (fromRemote) suppressEcho(900);
    const activeSource = roomStateRef.current.source;
    if (activeSource?.type === 'youtube' && ytReadyRef.current && ytPlayerRef.current?.pauseVideo) {
      ytPlayerRef.current.pauseVideo();
      return;
    }
    videoRef.current?.pause();
  };

  useImperativeHandle(ref, () => ({
    getCurrentTime: getActiveTime,
    getDuration: getActiveDuration,
    isActuallyPlaying: getIsActuallyPlaying,
    seekTo: applySeek,
    play: applyPlay,
    pause: applyPause,
    getVideoElement: () => videoRef.current,
  }));

  // 1. YouTube IFrame Player API lifecycle
  useEffect(() => {
    setYtError(null);
    setYtReady(false);
    ytReadyRef.current = false;
    pendingSeekRef.current = null;
    if (ytPlayerRef.current) {
      try {
        ytPlayerRef.current.destroy();
      } catch {
        // ignore
      }
      ytPlayerRef.current = null;
    }
    if (source?.type !== 'youtube' || !source.youtubeId || !ytContainerRef.current) return;

    let cancelled = false;
    const mountId = `yt-mount-${Date.now()}`;
    const div = document.createElement('div');
    div.id = mountId;
    ytContainerRef.current.innerHTML = '';
    ytContainerRef.current.appendChild(div);

    loadYouTubeIframeApi().then(() => {
      if (cancelled) return;
      ytPlayerRef.current = new window.YT.Player(mountId, {
        width: '100%',
        height: '100%',
        videoId: source.youtubeId,
        playerVars: {
          autoplay: roomStateRef.current.isPlaying ? 1 : 0,
          controls: 1,
          disablekb: 0,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          origin: window.location.origin,
          start: Math.floor(roomStateRef.current.positionSec || 0),
        },
        events: {
          onReady: () => {
            if (cancelled) return;
            ytReadyRef.current = true;
            setYtReady(true);

            const targetPos = roomStateRef.current.positionSec || 0;
            suppressEcho(1500);
            if (targetPos > 0) {
              ytPlayerRef.current?.seekTo?.(targetPos, true);
            }
            if (roomStateRef.current.isPlaying) {
              ytPlayerRef.current?.playVideo?.();
            } else {
              ytPlayerRef.current?.pauseVideo?.();
            }
          },
          onStateChange: (evt: { data: number }) => {
            if (cancelled) return;
            if (isEchoSuppressed()) return;
            if (pendingSeekRef.current && Date.now() < pendingSeekRef.current.expiresAtMs) return;

            const dur = Number(ytPlayerRef.current?.getDuration?.()) || 0;
            const cur = Number(ytPlayerRef.current?.getCurrentTime?.()) || 0;
            const expected = getExpectedPositionSec(roomStateRef.current, getEstimatedServerNowMs());
            const jumped = Math.abs(cur - expected) >= 1.5;

            // Mirror native YouTube play, pause, and seekbar scrubbing to the shared room state
            if (evt.data === 1) {
              if (!roomStateRef.current.isPlaying) {
                onUserPlayRef.current(cur);
              } else if (jumped) {
                onUserSeekRef.current(cur);
              }
            } else if (evt.data === 2) {
              if (roomStateRef.current.isPlaying) {
                onUserPauseRef.current(cur);
              } else if (jumped) {
                onUserSeekRef.current(cur);
              }
            } else if (evt.data === 0 && roomStateRef.current.isPlaying) {
              onUserPauseRef.current(dur || cur);
            }
          },
          onError: (evt: { data: number }) => {
            const msg = getYouTubeErrorMessage(evt.data);
            setYtError(msg);
            onLocalError(msg);
          },
        },
      });
    });

    return () => {
      cancelled = true;
      ytReadyRef.current = false;
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // ignore
        }
        ytPlayerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.id, source?.type, source?.youtubeId]);

  // 2. Direct / HLS / Local HTML5 video attachment
  useEffect(() => {
    setDirectError(null);
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const video = videoRef.current;
    if (!video || !source || source.type === 'youtube' || source.type === 'gdrive') {
      return;
    }

    if (source.type === 'hls' && source.url) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = source.url;
      } else if (Hls.isSupported()) {
        const hls = new Hls({
          lowLatencyMode: true,
          capLevelToPlayerSize: true,
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          startLevel: -1, // automatic adaptive bitrate
        });
        hlsRef.current = hls;
        hls.loadSource(source.url);
        hls.attachMedia(video);
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (data.fatal) {
            const msg = 'Could not stream this HLS playlist. Confirm the URL is publicly accessible with CORS enabled.';
            setDirectError(msg);
            onLocalError(msg);
          }
        });
      } else {
        setDirectError('HLS playback is not supported in this browser.');
      }
      return;
    }

    if (source.type === 'direct' && source.url) {
      video.srcObject = null;
      video.src = source.url;
      return;
    }

    if (source.type === 'local') {
      if (isLocalOwner && localFileUrl) {
        video.srcObject = null;
        video.src = localFileUrl;
      } else if (!isLocalOwner && remoteStream) {
        video.removeAttribute('src');
        video.srcObject = remoteStream;
      } else if (!isLocalOwner && remoteChunkUrl) {
        video.srcObject = null;
        video.src = remoteChunkUrl;
      }
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [source, isLocalOwner, localFileUrl, remoteStream, remoteChunkUrl, onLocalError]);

  // 3. Google Drive progressive Range-request streamer (never puts access token in URLs)
  useEffect(() => {
    setDriveUrl(null);
    setDriveNotice(null);
    setDrivePreviewMode(Boolean(source?.drivePreviewFallback));
    if (driveStreamRef.current) {
      driveStreamRef.current.dispose();
      driveStreamRef.current = null;
    }
    if (source?.type !== 'gdrive' || !source.driveFileId) return;

    if (source.drivePreviewFallback) {
      setDriveNotice('Preview mode: pick the file via Google Drive for full direct synced seeking.');
      return;
    }

    if (!driveAccessToken) {
      setDriveNotice('Connect your Google account to stream this private Drive file directly.');
      return;
    }

    const abort = new AbortController();
    setDriveLoading(true);
    createDriveProgressiveStream(
      source.driveFileId,
      source.mimeType || 'video/mp4',
      driveAccessToken,
      abort.signal
    )
      .then((controller) => {
        if (abort.signal.aborted) {
          controller.dispose();
          return;
        }
        driveStreamRef.current = controller;
        setDriveUrl(controller.objectUrl);
        setDrivePreviewMode(false);
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        const code = err instanceof Error ? err.message : '';
        if (code === 'AUTH_EXPIRED') {
          setDriveNotice('Google Drive session expired. Reconnect to continue streaming.');
        } else {
          // Graceful fallback to Google Drive official embed preview for non-fragmented/large files
          setDrivePreviewMode(true);
          setDriveNotice('Using Drive preview embed for this video codec or file size.');
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setDriveLoading(false);
      });

    return () => {
      abort.abort();
      if (driveStreamRef.current) {
        driveStreamRef.current.dispose();
        driveStreamRef.current = null;
      }
    };
  }, [source?.id, source?.type, source?.driveFileId, source?.drivePreviewFallback, source?.mimeType, driveAccessToken]);

  // Attach Drive blob/MSE objectUrl cleanly
  useEffect(() => {
    if (source?.type === 'gdrive' && driveUrl && videoRef.current) {
      videoRef.current.srcObject = null;
      videoRef.current.src = driveUrl;
    }
  }, [source?.type, driveUrl]);

  // 4. Periodic drift reconciliation loop
  useEffect(() => {
    const id = window.setInterval(() => {
      const state = roomStateRef.current;
      if (!state.source) return;
      if (state.source.type === 'gdrive' && drivePreviewMode) return;
      if (state.source.type === 'youtube' && !ytReadyRef.current) return;

      const currentPos = getActiveTime();

      // Skip drift fighting while a manual seek is still settling inside YouTube/HLS
      if (pendingSeekRef.current && Date.now() < pendingSeekRef.current.expiresAtMs) {
        return;
      }

      // Receiver of live MediaStream P2P doesn't seek the live track directly
      const isLiveRemoteStream = state.source.type === 'local' && !isLocalOwner && Boolean(remoteStream);
      if (isLiveRemoteStream) {
        if (state.isPlaying && videoRef.current?.paused) {
          applyPlay(true);
        } else if (!state.isPlaying && videoRef.current && !videoRef.current.paused) {
          applyPause(true);
        }
        return;
      }

      // Apply play/pause state reconciliation (also pauses YouTube while buffering!)
      if (state.source.type === 'youtube' && ytPlayerRef.current?.getPlayerState) {
        const pState = ytPlayerRef.current.getPlayerState();
        if (state.isPlaying && pState !== 1 && pState !== 3) {
          suppressEcho(800);
          ytPlayerRef.current.playVideo();
        } else if (!state.isPlaying && (pState === 1 || pState === 3)) {
          suppressEcho(800);
          ytPlayerRef.current.pauseVideo();
        }
      } else if (videoRef.current && videoRef.current.readyState >= 1) {
        if (state.isPlaying && videoRef.current.paused) {
          suppressEcho(800);
          videoRef.current.play().catch(() => setAutoplayBlocked(true));
        } else if (!state.isPlaying && !videoRef.current.paused) {
          suppressEcho(800);
          videoRef.current.pause();
        }
      }

      // Compute drift correction against shared server clock
      const corr = computeDriftCorrection(currentPos, state, getEstimatedServerNowMs());
      if (corr.action === 'seek') {
        applySeek(corr.targetPositionSec, true);
        if (videoRef.current) videoRef.current.playbackRate = state.playbackRate || 1;
        if (ytPlayerRef.current?.setPlaybackRate) ytPlayerRef.current.setPlaybackRate(state.playbackRate || 1);
      } else if (corr.action === 'rate') {
        if (videoRef.current) videoRef.current.playbackRate = corr.playbackRate;
      } else {
        if (videoRef.current && videoRef.current.playbackRate !== (state.playbackRate || 1)) {
          videoRef.current.playbackRate = state.playbackRate || 1;
        }
      }
    }, 500);

    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ytReady, drivePreviewMode, isLocalOwner, remoteStream, getEstimatedServerNowMs]);

  const isHtml5Video =
    source?.type === 'direct' ||
    source?.type === 'hls' ||
    source?.type === 'local' ||
    (source?.type === 'gdrive' && Boolean(driveUrl) && !drivePreviewMode);

  return (
    <div
      ref={containerRef}
      data-testid="video-stage"
      className="relative flex w-full flex-1 min-h-[240px] items-center justify-center bg-black overflow-hidden"
    >
      {/* Empty room state */}
      {!source && (
        <div className="flex h-full w-full flex-col items-center justify-center border-y border-[#141414] px-6 text-center">
          <p className="text-sm font-medium text-[#d4d4d4]">No video loaded</p>
          <p className="mt-1.5 max-w-sm text-xs text-[#737373]">
            Paste a YouTube or direct video link, choose from Google Drive, or pick a local file below.
          </p>
        </div>
      )}

      {/* YouTube Official IFrame Stage */}
      {source?.type === 'youtube' && (
        <div className="relative w-full max-w-[1440px] aspect-video max-h-full bg-black">
          <div ref={ytContainerRef} className="h-full w-full" />
          {ytError && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/95 p-6 text-center">
              <p className="max-w-sm text-sm text-[#fca5a5]">{ytError}</p>
            </div>
          )}
        </div>
      )}

      {/* Google Drive Embed Preview fallback (notice sits above iframe so Drive controls remain unobstructed) */}
      {source?.type === 'gdrive' && drivePreviewMode && source.driveFileId && (
        <div className="relative flex h-full w-full flex-col bg-black">
          {driveNotice && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#141414] bg-black px-4 py-2 text-xs text-[#a3a3a3]">
              <span className="truncate">{driveNotice}</span>
              <button
                type="button"
                onClick={onOpenDriveModal}
                className="shrink-0 text-white underline underline-offset-4 hover:text-[#d4d4d4]"
              >
                Open Drive
              </button>
            </div>
          )}
          <div className="flex flex-1 min-h-0 w-full items-center justify-center bg-black">
            <iframe
              title={source.title}
              src={`https://drive.google.com/file/d/${encodeURIComponent(source.driveFileId)}/preview`}
              className="h-full w-full max-w-[1440px] border-0 bg-black"
              allow="autoplay; fullscreen"
            />
          </div>
        </div>
      )}

      {/* Google Drive auth prompt / loading */}
      {source?.type === 'gdrive' && !drivePreviewMode && !driveUrl && (
        <div className="flex h-full w-full flex-col items-center justify-center border-y border-[#141414] px-6 text-center">
          {driveLoading ? (
            <p className="text-sm text-[#a3a3a3]">Starting direct Google Drive stream...</p>
          ) : (
            <>
              <p className="text-sm font-medium text-white">{source.title}</p>
              <p className="mt-1.5 max-w-sm text-xs text-[#8a8a8a]">
                {driveNotice || 'Sign in with Google Drive to stream this private file directly.'}
              </p>
              <button
                type="button"
                onClick={onOpenDriveModal}
                className="mt-4 min-h-[44px] bg-white px-5 py-2.5 text-sm font-medium text-black hover:bg-[#e5e5e5] transition-colors"
              >
                Connect Google Drive
              </button>
            </>
          )}
        </div>
      )}

      {/* Native HTML5 Video with built-in controls (Direct MP4/WEBM/MOV/MKV, HLS, Drive MSE, Local WebRTC P2P) */}
      <video
        ref={videoRef}
        controls
        playsInline
        preload="metadata"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          const targetPos = roomStateRef.current.positionSec || 0;
          if (targetPos > 0) {
            suppressEcho(900);
            try {
              el.currentTime = targetPos;
            } catch {
              // ignore
            }
          }
        }}
        onPlay={(e) => {
          if (isEchoSuppressed()) return;
          if (!roomStateRef.current.isPlaying) {
            onUserPlayRef.current(e.currentTarget.currentTime || 0);
          }
        }}
        onPause={(e) => {
          if (isEchoSuppressed()) return;
          if (roomStateRef.current.isPlaying) {
            onUserPauseRef.current(e.currentTarget.currentTime || 0);
          }
        }}
        onSeeked={(e) => {
          if (isEchoSuppressed()) return;
          if (pendingSeekRef.current && Date.now() < pendingSeekRef.current.expiresAtMs) return;
          onUserSeekRef.current(e.currentTarget.currentTime || 0);
        }}
        onError={() => {
          if (source?.type === 'direct') {
            const msg = 'Could not play this direct video URL. Confirm the codec is supported and the server allows streaming.';
            setDirectError(msg);
            onLocalError(msg);
          }
        }}
        className={
          isHtml5Video
            ? 'h-full w-full max-w-[1440px] max-h-full bg-black object-contain'
            : 'hidden'
        }
      />

      {/* Local P2P waiting/missing file overlays */}
      {source?.type === 'local' && isLocalOwner && !localFileUrl && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/95 px-6 text-center">
          <p className="text-sm font-medium text-white">Re-select local video</p>
          <p className="mt-1.5 max-w-xs text-xs text-[#8a8a8a]">
            The page reloaded. Select "{source.title}" again to continue streaming to your partner.
          </p>
          <button
            type="button"
            onClick={onSelectLocalFile}
            className="mt-4 min-h-[44px] bg-white px-5 py-2.5 text-sm font-medium text-black hover:bg-[#e5e5e5] transition-colors"
          >
            Choose File
          </button>
        </div>
      )}

      {source?.type === 'local' && !isLocalOwner && !remoteStream && !remoteChunkUrl && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/95 px-6 text-center">
          <p className="text-sm font-medium text-white">{source.title}</p>
          <p className="mt-1.5 max-w-sm text-xs text-[#8a8a8a]">
            {p2pError
              ? p2pError
              : !partnerOnline
                ? 'Waiting for your partner’s device to reconnect to stream this local file.'
                : p2pState === 'connecting'
                  ? 'Connecting direct peer-to-peer stream...'
                  : 'Ready to receive peer-to-peer stream from your partner.'}
          </p>
          {partnerOnline && (
            <button
              type="button"
              onClick={onRequestLocalStream}
              className="mt-4 min-h-[44px] border border-[#333333] bg-[#0f0f0f] px-5 py-2.5 text-sm font-medium text-white hover:border-white transition-colors"
            >
              Connect Stream
            </button>
          )}
        </div>
      )}

      {directError && source?.type === 'direct' && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/95 p-6 text-center">
          <p className="max-w-sm text-sm text-[#fca5a5]">{directError}</p>
        </div>
      )}

      {autoplayBlocked && roomState.isPlaying && (
        <button
          type="button"
          onClick={() => applyPlay()}
          className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm font-medium text-white"
        >
          Tap to start synced playback
        </button>
      )}
    </div>
  );
});
