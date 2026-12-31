import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampSeekPosition,
  computeClockSample,
  computeDriftCorrection,
  formatTime,
  getExpectedPositionSec,
  selectBestClockOffset,
  shouldApplyIncomingSeq,
  shouldPauseOnToggle,
} from './syncEngine';
import { createEmptyRoomState } from '../shared/protocol';

test('computes clock offset and selects minimum-RTT sample', () => {
  const s1 = computeClockSample(1000, 1120, 1080); // rtt 80, midpoint 1040, offset +80
  const s2 = computeClockSample(2000, 2070, 2020); // rtt 20, midpoint 2010, offset +60
  assert.equal(s1.rttMs, 80);
  assert.equal(s1.offsetMs, 80);
  assert.equal(s2.rttMs, 20);
  assert.equal(selectBestClockOffset([s1, s2]), 60);
});

test('calculates expected playback position when playing and paused', () => {
  const base = createEmptyRoomState(10_000);
  const playing = { ...base, isPlaying: true, positionSec: 20, anchorServerTimeMs: 10_000, playbackRate: 1 };
  assert.equal(getExpectedPositionSec(playing, 12_500), 22.5);

  const paused = { ...playing, isPlaying: false };
  assert.equal(getExpectedPositionSec(paused, 20_000), 20);
});

test('applies deadband, gentle rate nudge, and hard seek drift correction', () => {
  const playing = {
    ...createEmptyRoomState(10_000),
    isPlaying: true,
    positionSec: 100,
    anchorServerTimeMs: 10_000,
    playbackRate: 1,
  };

  assert.equal(computeDriftCorrection(99.92, playing, 10_000).action, 'none');

  const softBehind = computeDriftCorrection(99.4, playing, 10_000);
  assert.equal(softBehind.action, 'rate');
  assert.ok(softBehind.playbackRate > 1);

  const softAhead = computeDriftCorrection(100.6, playing, 10_000);
  assert.equal(softAhead.action, 'rate');
  assert.ok(softAhead.playbackRate < 1);

  const big = computeDriftCorrection(95, playing, 10_000);
  assert.equal(big.action, 'seek');
  assert.equal(big.targetPositionSec, 100);

  const paused = { ...playing, isPlaying: false };
  assert.equal(computeDriftCorrection(99.5, paused, 10_000).action, 'seek');
  assert.equal(computeDriftCorrection(99.9, paused, 10_000).action, 'none');
});

test('rejects stale out-of-order seq numbers, resolves toggle play, clamps seeks, and formats timestamps', () => {
  assert.equal(shouldApplyIncomingSeq(5, 4), false);
  assert.equal(shouldApplyIncomingSeq(5, 5), true);
  assert.equal(shouldApplyIncomingSeq(5, 6), true);

  assert.equal(shouldPauseOnToggle(false, false), false);
  assert.equal(shouldPauseOnToggle(true, false), true);
  assert.equal(shouldPauseOnToggle(false, true), true); // e.g., user tapped play inside YouTube iframe
  assert.equal(shouldPauseOnToggle(true, true), true);

  assert.equal(clampSeekPosition(-10, 120), 0);
  assert.equal(clampSeekPosition(150, 120), 120);
  assert.equal(clampSeekPosition(45, 0), 45);

  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3661), '1:01:01');
  assert.equal(formatTime(-5), '0:00');
});
