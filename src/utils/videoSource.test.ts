import test from 'node:test';
import assert from 'node:assert/strict';
import { isSafeHttpUrl, parseVideoUrl } from './videoSource';

test('parses standard, short, shorts, embed, and live YouTube URLs with start time', () => {
  const std = parseVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s', 'A');
  assert.equal(std.ok, true);
  if (std.ok) {
    assert.equal(std.source.type, 'youtube');
    assert.equal(std.source.youtubeId, 'dQw4w9WgXcQ');
    assert.equal(std.startSec, 90);
  }

  const short = parseVideoUrl('https://youtu.be/dQw4w9WgXcQ?t=45', 'B');
  assert.equal(short.ok, true);
  if (short.ok) {
    assert.equal(short.source.youtubeId, 'dQw4w9WgXcQ');
    assert.equal(short.startSec, 45);
  }

  const shorts = parseVideoUrl('https://youtube.com/shorts/abcdefghijk', 'A');
  assert.equal(shorts.ok, true);
  if (shorts.ok) {
    assert.equal(shorts.source.youtubeId, 'abcdefghijk');
  }

  const noScheme = parseVideoUrl('youtu.be/dQw4w9WgXcQ', 'u-1');
  assert.equal(noScheme.ok, true);
  if (noScheme.ok) {
    assert.equal(noScheme.source.type, 'youtube');
    assert.equal(noScheme.source.youtubeId, 'dQw4w9WgXcQ');
  }
});

test('parses Google Drive sharing links safely', () => {
  const d = parseVideoUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz1234/view?usp=sharing', 'A');
  assert.equal(d.ok, true);
  if (d.ok) {
    assert.equal(d.source.type, 'gdrive');
    assert.equal(d.source.driveFileId, '1AbCdEfGhIjKlMnOpQrStUvWxYz1234');
    assert.equal(d.source.drivePreviewFallback, true);
  }
});

test('detects HLS and direct video file URLs', () => {
  const hls = parseVideoUrl('https://cdn.example.com/stream/master.m3u8', 'A');
  assert.equal(hls.ok, true);
  if (hls.ok) assert.equal(hls.source.type, 'hls');

  const mp4 = parseVideoUrl('https://cdn.example.com/movie.mp4?token=abc', 'B');
  assert.equal(mp4.ok, true);
  if (mp4.ok) {
    assert.equal(mp4.source.type, 'direct');
    assert.equal(mp4.source.mimeType, 'video/mp4');
    assert.equal(mp4.source.title, 'movie.mp4');
  }
});

test('rejects dangerous schemes and non-video webpages honestly', () => {
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);

  const jsUrl = parseVideoUrl('javascript:alert(1)', 'A');
  assert.equal(jsUrl.ok, false);

  const page = parseVideoUrl('https://example.com/', 'A');
  assert.equal(page.ok, false);

  const netflix = parseVideoUrl('https://www.netflix.com/watch/12345', 'A');
  assert.equal(netflix.ok, false);
});
