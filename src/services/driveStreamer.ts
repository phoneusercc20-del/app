/**
 * Progressive Google Drive video streamer.
 * Uses HTTP Range requests with the in-memory OAuth Bearer header so access tokens
 * never appear in URLs, query parameters, or browser storage.
 * Streams into MediaSource when supported and keeps memory bounded; falls back to
 * official Drive preview embed when direct API playback is unsupported by the container.
 */

const CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB progressive chunks (low RAM & fast start)

export interface DriveStreamController {
  objectUrl: string;
  dispose: () => void;
  mode: 'mse' | 'blob';
}

export async function createDriveProgressiveStream(
  fileId: string,
  mimeType: string,
  accessToken: string,
  signal: AbortSignal,
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void
): Promise<DriveStreamController> {
  const endpoint = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;

  // Probe the first byte range with Bearer header to verify direct API access and total length.
  const firstEnd = CHUNK_SIZE_BYTES - 1;
  const firstRes = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Range: `bytes=0-${firstEnd}`,
    },
    signal,
  });

  if (firstRes.status === 401) {
    throw new Error('AUTH_EXPIRED');
  }
  if (!firstRes.ok && firstRes.status !== 206) {
    throw new Error(`DRIVE_STREAM_${firstRes.status}`);
  }

  const contentRange = firstRes.headers.get('content-range');
  const totalBytes = contentRange
    ? (() => {
        const match = contentRange.match(/\/(\d+)$/);
        return match ? parseInt(match[1], 10) : null;
      })()
    : Number(firstRes.headers.get('content-length') || 0) || null;

  const firstChunk = await firstRes.arrayBuffer();
  onProgress?.(firstChunk.byteLength, totalBytes);

  // Pick a compatible MSE codec string if browser supports progressive MSE for this container.
  const candidateCodecs =
    mimeType === 'video/webm'
      ? ['video/webm; codecs="vp9,opus"', 'video/webm; codecs="vp8,vorbis"']
      : ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4; codecs="avc1.4d401f, mp4a.40.2"'];

  const supportedCodec =
    typeof MediaSource !== 'undefined'
      ? candidateCodecs.find((c) => MediaSource.isTypeSupported(c))
      : undefined;

  if (supportedCodec && totalBytes && totalBytes > firstChunk.byteLength && firstRes.status === 206) {
    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    let disposed = false;

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      try {
        if (mediaSource.readyState === 'open') mediaSource.endOfStream();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(objectUrl);
    };

    mediaSource.addEventListener('sourceopen', async () => {
      if (disposed) return;
      let sb: SourceBuffer;
      try {
        sb = mediaSource.addSourceBuffer(supportedCodec);
      } catch {
        cleanup();
        return;
      }

      const appendChunk = (buf: ArrayBuffer) =>
        new Promise<void>((resolve, reject) => {
          if (disposed) {
            resolve();
            return;
          }
          const onEnd = () => {
            sb.removeEventListener('updateend', onEnd);
            sb.removeEventListener('error', onErr);
            resolve();
          };
          const onErr = () => {
            sb.removeEventListener('updateend', onEnd);
            sb.removeEventListener('error', onErr);
            reject(new Error('MSE append failed'));
          };
          sb.addEventListener('updateend', onEnd);
          sb.addEventListener('error', onErr);
          try {
            sb.appendBuffer(buf);
          } catch (e) {
            sb.removeEventListener('updateend', onEnd);
            sb.removeEventListener('error', onErr);
            reject(e);
          }
        });

      try {
        await appendChunk(firstChunk);
        let offset = firstChunk.byteLength;
        while (offset < totalBytes && !disposed && !signal.aborted) {
          // Bound in-memory buffer ahead to ~16 MB so phone RAM stays minimal
          if (sb.buffered.length > 0 && sb.buffered.end(sb.buffered.length - 1) - sb.buffered.start(0) > 45) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          const end = Math.min(offset + CHUNK_SIZE_BYTES - 1, totalBytes - 1);
          const res = await fetch(endpoint, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Range: `bytes=${offset}-${end}`,
            },
            signal,
          });
          if (!res.ok && res.status !== 206) break;
          const nextBuf = await res.arrayBuffer();
          if (nextBuf.byteLength === 0) break;
          await appendChunk(nextBuf);
          offset += nextBuf.byteLength;
          onProgress?.(offset, totalBytes);
        }
        if (!disposed && mediaSource.readyState === 'open') {
          try {
            mediaSource.endOfStream();
          } catch {
            // ignore
          }
        }
      } catch {
        // Silently abort on cancel/unmount; UI handles fallback if video element errors
      }
    });

    return { objectUrl, dispose: cleanup, mode: 'mse' };
  }

  // Fallback for non-fragmented MP4s / MOV / browsers without MSE codec match:
  // load directly with Authorization header as a single object URL ONLY if small (<= 60 MB),
  // otherwise ask caller to fall back to Drive's official embed preview so we never exhaust phone RAM.
  if (totalBytes && totalBytes > 60 * 1024 * 1024) {
    throw new Error('USE_PREVIEW_EMBED');
  }

  const parts: ArrayBuffer[] = [firstChunk];
  if (firstRes.status === 206 && totalBytes && firstChunk.byteLength < totalBytes) {
    const restRes = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Range: `bytes=${firstChunk.byteLength}-${totalBytes - 1}`,
      },
      signal,
    });
    if (!restRes.ok && restRes.status !== 206) {
      throw new Error(`DRIVE_STREAM_${restRes.status}`);
    }
    const restBuf = await restRes.arrayBuffer();
    parts.push(restBuf);
    onProgress?.(firstChunk.byteLength + restBuf.byteLength, totalBytes);
  }

  const blob = new Blob(parts, { type: mimeType || 'video/mp4' });
  const objectUrl = URL.createObjectURL(blob);
  return {
    objectUrl,
    mode: 'blob',
    dispose: () => URL.revokeObjectURL(objectUrl),
  };
}
