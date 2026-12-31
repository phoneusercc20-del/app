import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, FolderOpen, HardDrive } from 'lucide-react';
import type { User } from 'firebase/auth';
import { describeSourceType, parseVideoUrl } from './utils/videoSource';
import { useRoomSocket } from './hooks/useRoomSocket';
import { useWebRTCStream, type QualityProfile } from './hooks/useWebRTCStream';
import {
  fetchDriveFileMetadata,
  getDriveAccessToken,
  initGoogleAuth,
  openGoogleDriveVideoPicker,
  signInWithGoogleForDrive,
  signOutGoogle,
} from './services/googleAuth';
import { GoogleDriveModal } from './components/GoogleDriveModal';
import { VideoStage, type VideoStageHandle } from './components/VideoStage';
import { PWAInstallButton } from './components/PWAInstallButton';

export default function App() {
  // Input & media state
  const [urlInput, setUrlInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);

  // Local device file state (never uploaded to server)
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [localFileUrl, setLocalFileUrl] = useState<string | null>(null);
  const [qualityProfile, setQualityProfile] = useState<QualityProfile>('data-saver');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoStageRef = useRef<VideoStageHandle | null>(null);

  // Google Drive auth state (access token held strictly in memory)
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [googleUser, setGoogleUser] = useState<User | null>(null);
  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [isSigningInDrive, setIsSigningInDrive] = useState(false);
  const [isOpeningPicker, setIsOpeningPicker] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);

  // Listen to Firebase Auth state for Google Drive (in-memory token only)
  useEffect(() => {
    return initGoogleAuth(
      (user, token) => {
        setGoogleUser(user);
        setDriveToken(token);
      },
      () => {
        setGoogleUser(null);
        setDriveToken(null);
      }
    );
  }, []);

  // Cleanup local object URL when replaced/unmounted
  useEffect(() => {
    return () => {
      if (localFileUrl) URL.revokeObjectURL(localFileUrl);
    };
  }, [localFileUrl]);

  const signalHandlerRef = useRef<(payload: any) => void>(() => {});

  const {
    status: wsStatus,
    slot,
    partnerOnline,
    onlineCount,
    roomState,
    rttMs,
    getEstimatedServerNowMs,
    sendPlay,
    sendPause,
    sendSeek,
    sendSetSource,
    sendSignal,
  } = useRoomSocket({
    enabled: true,
    onSignal: (_from, payload) => {
      signalHandlerRef.current(payload);
    },
    onStateEvent: (nextState) => {
      // Immediately reflect authoritative play/pause/seek on active media engine
      const stage = videoStageRef.current;
      if (!stage || !nextState.source) return;
      if (nextState.source.type === 'gdrive' && nextState.source.drivePreviewFallback) return;
      const target = nextState.isPlaying
        ? Math.max(
            0,
            nextState.positionSec +
              Math.max(0, (getEstimatedServerNowMs() - nextState.anchorServerTimeMs) / 1000)
          )
        : nextState.positionSec;
      const cur = stage.getCurrentTime();
      if (Math.abs(target - cur) >= 0.25) {
        stage.seekTo(target, true);
      }
      if (nextState.isPlaying) {
        stage.play(true).catch(() => {});
      } else {
        stage.pause(true);
      }
    },
  });

  const activeSlot = slot || 'viewer';

  const {
    p2pState,
    remoteStream,
    remoteChunkUrl,
    p2pError,
    bitrateKbps,
    handleSignal,
    requestLocalStreamFromPeer,
    cleanupPeer,
  } = useWebRTCStream({
    enabled: true,
    sendSignal,
    localFile,
    localVideoEl: videoStageRef.current?.getVideoElement() || null,
    qualityProfile,
  });

  signalHandlerRef.current = handleSignal;

  // Automatically request WebRTC stream when someone else shares a local file
  const lastRequestedLocalIdRef = useRef<string | null>(null);
  useEffect(() => {
    const src = roomState.source;
    if (
      src?.type === 'local' &&
      slot &&
      src.ownerSlot !== slot &&
      partnerOnline &&
      !remoteStream &&
      !remoteChunkUrl &&
      lastRequestedLocalIdRef.current !== src.id
    ) {
      lastRequestedLocalIdRef.current = src.id;
      requestLocalStreamFromPeer();
    }
    if (!src || src.type !== 'local') {
      lastRequestedLocalIdRef.current = null;
      cleanupPeer();
    }
  }, [roomState.source, slot, partnerOnline, remoteStream, remoteChunkUrl, requestLocalStreamFromPeer, cleanupPeer]);

  const handleLoadUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseVideoUrl(urlInput, activeSlot);
    if (!parsed.ok) {
      setInputError(parsed.error);
      return;
    }
    setInputError(null);
    setLocalFile(null);
    if (localFileUrl) {
      URL.revokeObjectURL(localFileUrl);
      setLocalFileUrl(null);
    }
    sendSetSource(parsed.source, parsed.startSec || 0, false);
    setUrlInput('');
  };

  const handleLocalFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setInputError(null);

    if (localFileUrl) URL.revokeObjectURL(localFileUrl);
    const objectUrl = URL.createObjectURL(file);
    setLocalFile(file);
    setLocalFileUrl(objectUrl);

    sendSetSource(
      {
        id: `loc-${Date.now().toString(36)}`,
        type: 'local',
        title: file.name,
        mimeType: file.type || 'video/mp4',
        sizeBytes: file.size,
        ownerSlot: activeSlot,
      },
      0,
      false
    );
  };

  const handleDriveSignIn = async () => {
    setDriveError(null);
    setIsSigningInDrive(true);
    try {
      const { user, accessToken } = await signInWithGoogleForDrive();
      setGoogleUser(user);
      setDriveToken(accessToken);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'auth/unauthorized-domain') {
        setDriveError('This URL is not yet authorized in Google sign-in settings. You can still paste a Drive link directly below.');
      } else if (code === 'auth/popup-blocked') {
        setDriveError('Pop-up was blocked by your browser. Allow pop-ups and try again.');
      } else if (code === 'auth/popup-closed-by-user') {
        setDriveError('Google sign-in window was closed before finishing.');
      } else {
        setDriveError('Google sign-in failed. Allow pop-ups and try again.');
      }
    } finally {
      setIsSigningInDrive(false);
    }
  };

  const handleDrivePickVideo = async () => {
    const token = driveToken || getDriveAccessToken();
    if (!token) {
      setDriveError('Please sign in with Google first.');
      return;
    }
    setDriveError(null);
    setIsOpeningPicker(true);
    try {
      const picked = await openGoogleDriveVideoPicker(token);
      if (!picked) return;
      let meta = picked;
      try {
        meta = await fetchDriveFileMetadata(picked.id, token);
      } catch (err) {
        if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
          setDriveToken(null);
          setDriveError('Google Drive session expired. Sign in again.');
          return;
        }
      }
      setLocalFile(null);
      if (localFileUrl) {
        URL.revokeObjectURL(localFileUrl);
        setLocalFileUrl(null);
      }
      setInputError(null);
      sendSetSource(
        {
          id: `gd-${Date.now().toString(36)}`,
          type: 'gdrive',
          driveFileId: meta.id,
          url: `https://drive.google.com/file/d/${meta.id}/view`,
          title: meta.name,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          ownerSlot: activeSlot,
          drivePreviewFallback: false,
        },
        0,
        false
      );
      setDriveModalOpen(false);
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Failed to open Google Picker.');
    } finally {
      setIsOpeningPicker(false);
    }
  };

  const handleDriveSignOut = async () => {
    await signOutGoogle();
    setGoogleUser(null);
    setDriveToken(null);
    setDriveError(null);
  };

  const handleUserPlay = useCallback((pos: number) => {
    sendPlay(pos);
  }, [sendPlay]);

  const handleUserPause = useCallback((pos: number) => {
    sendPause(pos);
  }, [sendPause]);

  const handleUserSeek = useCallback((pos: number) => {
    sendSeek(pos, roomState.isPlaying);
  }, [sendSeek, roomState.isPlaying]);

  // Derive concise real connection/presence indicator text
  const syncLabel =
    wsStatus === 'offline'
      ? 'Offline'
      : wsStatus === 'reconnecting'
        ? 'Reconnecting'
        : wsStatus === 'connecting'
          ? 'Connecting'
          : onlineCount > 2
            ? `${onlineCount} online`
            : partnerOnline
              ? 'Partner online'
              : 'Waiting for partner';

  const statusDotClass =
    wsStatus === 'connected' && partnerOnline
      ? 'bg-emerald-400'
      : wsStatus === 'connected'
        ? 'bg-neutral-400'
        : 'bg-amber-400';

  return (
    <div className="flex h-[100dvh] w-full flex-col bg-black text-white overflow-hidden">
      {/* 1. Minimal header: Brand wordmark + real presence indicator + optional PWA install */}
      <header className="flex h-14 w-full shrink-0 items-center justify-between gap-4 border-b border-[#141414] bg-black px-4 pt-safe">
        <span className="text-base font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          TwoStream
        </span>

        <div className="flex items-center gap-3 min-w-0">
          <div
            data-testid="sync-status"
            className="flex items-center gap-2 text-xs text-[#a3a3a3] whitespace-nowrap"
            aria-live="polite"
          >
            <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${statusDotClass}`} aria-hidden="true" />
            <span>{syncLabel}</span>
            {rttMs !== null && wsStatus === 'connected' && (
              <span className="hidden sm:inline font-mono text-[11px] text-[#737373] tabular-nums">
                · {rttMs} ms
              </span>
            )}
          </div>
          <PWAInstallButton />
        </div>
      </header>

      {/* 2. Primary Video Stage (uses native player controls) */}
      <main className="flex flex-1 min-h-0 flex-col bg-black">
        <VideoStage
          ref={videoStageRef}
          roomState={roomState}
          mySlot={slot}
          getEstimatedServerNowMs={getEstimatedServerNowMs}
          driveAccessToken={driveToken}
          onOpenDriveModal={() => setDriveModalOpen(true)}
          localFileUrl={localFileUrl}
          remoteStream={remoteStream}
          remoteChunkUrl={remoteChunkUrl}
          p2pState={p2pState}
          p2pError={p2pError}
          partnerOnline={partnerOnline}
          onRequestLocalStream={requestLocalStreamFromPeer}
          onSelectLocalFile={() => fileInputRef.current?.click()}
          onLocalError={setInputError}
          onUserPlay={handleUserPlay}
          onUserPause={handleUserPause}
          onUserSeek={handleUserSeek}
        />

        {/* Quiet single-line active source metadata */}
        {roomState.source && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[#141414] bg-black px-4 py-2 text-xs text-[#8a8a8a]">
            <span className="truncate">{roomState.source.title}</span>
            <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
              {roomState.source.type === 'local' && (
                <button
                  type="button"
                  onClick={() => setQualityProfile((q) => (q === 'data-saver' ? 'balanced' : 'data-saver'))}
                  className="text-xs text-[#a3a3a3] hover:text-white transition-colors"
                >
                  {qualityProfile === 'data-saver' ? 'Data saver' : 'Balanced'}
                  {bitrateKbps ? ` · ${bitrateKbps} kbps` : ''}
                </button>
              )}
              <span>{describeSourceType(roomState.source)}</span>
            </div>
          </div>
        )}

        {/* 3. Minimal Source Selector Bar: URL Input + Google Drive + Local File */}
        <section
          aria-label="Video sources"
          className="w-full shrink-0 border-t border-[#141414] bg-black px-4 py-3 pb-safe"
        >
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
            <form onSubmit={handleLoadUrl} noValidate className="flex flex-1 min-w-0 items-center border border-[#262626] bg-[#060606] focus-within:border-white transition-colors">
              <label htmlFor="video-url-input" className="sr-only">
                YouTube, Google Drive, or direct video URL
              </label>
              <input
                id="video-url-input"
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Paste YouTube, Drive, or direct video URL"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (inputError) setInputError(null);
                }}
                className="min-h-[44px] flex-1 min-w-0 bg-transparent px-3 text-sm text-white placeholder:text-[#666666] focus:outline-none"
              />
              <button
                type="submit"
                aria-label="Load video URL"
                className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center border-l border-[#262626] text-[#d4d4d4] hover:bg-[#141414] hover:text-white transition-colors"
              >
                <ArrowRight className="h-4 w-4" />
              </button>
            </form>

            <div className="grid grid-cols-2 sm:flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => setDriveModalOpen(true)}
                className="flex min-h-[44px] items-center justify-center gap-2 border border-[#262626] bg-[#060606] px-4 text-sm font-medium text-[#e5e5e5] hover:border-white hover:text-white transition-colors whitespace-nowrap"
              >
                <HardDrive className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Google Drive</span>
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex min-h-[44px] items-center justify-center gap-2 border border-[#262626] bg-[#060606] px-4 text-sm font-medium text-[#e5e5e5] hover:border-white hover:text-white transition-colors whitespace-nowrap"
              >
                <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Local File</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*"
                onChange={handleLocalFileChange}
                className="hidden"
                aria-label="Select local video file"
              />
            </div>
          </div>

          {inputError && (
            <p role="alert" className="mt-2 text-xs text-[#fca5a5]">
              {inputError}
            </p>
          )}
        </section>
      </main>

      <GoogleDriveModal
        isOpen={driveModalOpen}
        onClose={() => setDriveModalOpen(false)}
        googleUser={googleUser}
        hasToken={Boolean(driveToken)}
        isSigningIn={isSigningInDrive}
        isOpeningPicker={isOpeningPicker}
        error={driveError}
        onSignIn={handleDriveSignIn}
        onOpenPicker={handleDrivePickVideo}
        onSignOut={handleDriveSignOut}
      />
    </div>
  );
}
