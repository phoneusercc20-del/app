import type { RoomPlaybackState } from '../shared/protocol';

export interface ClockSample {
  rttMs: number;
  offsetMs: number;
}

export interface DriftCorrectionAction {
  action: 'none' | 'rate' | 'seek';
  targetPositionSec: number;
  playbackRate: number;
  driftSec: number;
}

export const SYNC_DEADBAND_SEC = 0.15;
export const SYNC_SOFT_MAX_DRIFT_SEC = 1.2;
export const SYNC_PAUSED_SEEK_THRESHOLD_SEC = 0.25;
export const MAX_CLOCK_SAMPLES = 8;

/**
 * Computes clock offset (serverTimeMs - clientMidpointMs) and RTT from a ping/pong exchange.
 */
export function computeClockSample(
  clientSentAt: number,
  serverTimeMs: number,
  clientReceivedAt: number
): ClockSample {
  const rttMs = Math.max(0, clientReceivedAt - clientSentAt);
  const midpoint = clientSentAt + rttMs / 2;
  return {
    rttMs,
    offsetMs: serverTimeMs - midpoint,
  };
}

/**
 * Picks the lowest-RTT clock sample from recent history to minimize asymmetric network jitter.
 */
export function selectBestClockOffset(samples: ClockSample[]): number {
  if (samples.length === 0) return 0;
  let best = samples[0];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].rttMs < best.rttMs) {
      best = samples[i];
    }
  }
  return best.offsetMs;
}

/**
 * Computes the authoritative shared playback position at a given estimated server timestamp.
 */
export function getExpectedPositionSec(
  state: RoomPlaybackState,
  estimatedServerNowMs: number
): number {
  if (!state.isPlaying) {
    return Math.max(0, state.positionSec);
  }
  const elapsedSec = Math.max(0, (estimatedServerNowMs - state.anchorServerTimeMs) / 1000);
  return Math.max(0, state.positionSec + elapsedSec * (state.playbackRate || 1));
}

/**
 * Returns true if an incoming room state event is strictly newer than the last applied seq.
 */
export function shouldApplyIncomingSeq(currentSeq: number, incomingSeq: number): boolean {
  return incomingSeq >= currentSeq;
}

/**
 * Decides how to reconcile local media element position against the shared room timeline:
 * - Small drift (< 0.15s): no action to keep playback smooth.
 * - Medium drift (0.15s..1.2s): subtle playbackRate nudge so audio avoids hard skips.
 * - Large drift (>= 1.2s) or paused mismatch (>= 0.25s): immediate hard seek.
 */
export function computeDriftCorrection(
  localPositionSec: number,
  state: RoomPlaybackState,
  estimatedServerNowMs: number
): DriftCorrectionAction {
  const baseRate = state.playbackRate || 1;
  const targetPositionSec = getExpectedPositionSec(state, estimatedServerNowMs);
  const driftSec = targetPositionSec - localPositionSec;
  const absDrift = Math.abs(driftSec);

  if (!state.isPlaying) {
    if (absDrift >= SYNC_PAUSED_SEEK_THRESHOLD_SEC) {
      return { action: 'seek', targetPositionSec, playbackRate: baseRate, driftSec };
    }
    return { action: 'none', targetPositionSec, playbackRate: baseRate, driftSec };
  }

  if (absDrift < SYNC_DEADBAND_SEC) {
    return { action: 'none', targetPositionSec, playbackRate: baseRate, driftSec };
  }

  if (absDrift < SYNC_SOFT_MAX_DRIFT_SEC) {
    const nudge = Math.min(0.08, Math.max(0.03, absDrift * 0.08));
    const adjustedRate = Number((baseRate + (driftSec > 0 ? nudge : -nudge)).toFixed(3));
    return { action: 'rate', targetPositionSec, playbackRate: adjustedRate, driftSec };
  }

  return { action: 'seek', targetPositionSec, playbackRate: baseRate, driftSec };
}

export function clampSeekPosition(targetSec: number, durationSec: number): number {
  if (!Number.isFinite(targetSec)) return 0;
  const safeTarget = Math.max(0, targetSec);
  if (Number.isFinite(durationSec) && durationSec > 0) {
    return Math.min(durationSec, safeTarget);
  }
  return safeTarget;
}

/**
 * Resolves whether pressing Play/Pause should pause or play based on BOTH the
 * shared room state AND the actual local media element state (so pressing Pause
 * always stops playback immediately even if the user started inside a YouTube iframe).
 */
export function shouldPauseOnToggle(roomIsPlaying: boolean, localIsActuallyPlaying: boolean): boolean {
  return roomIsPlaying || localIsActuallyPlaying;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
