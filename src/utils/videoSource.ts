import type { DeviceSlot, VideoSource } from '../shared/protocol';

export interface ParsedSourceResult {
  ok: true;
  source: VideoSource;
  startSec?: number;
}

export interface ParsedSourceError {
  ok: false;
  error: string;
}

export type ParseVideoInputResult = ParsedSourceResult | ParsedSourceError;

const DIRECT_VIDEO_EXTENSIONS = /\.(mp4|webm|mov|m4v|ogv|ogg|mkv)(\?|#|$)/i;
const HLS_EXTENSION = /\.m3u8(\?|#|$)/i;
const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const DRIVE_ID_RE = /^[a-zA-Z0-9_-]{15,64}$/;

const KNOWN_NON_DIRECT_HOSTS = [
  'netflix.com',
  'disneyplus.com',
  'hulu.com',
  'primevideo.com',
  'max.com',
  'hbomax.com',
  'twitch.tv',
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'vimeo.com',
  'dailymotion.com',
];

function makeSourceId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function parseYouTubeStartTime(url: URL): number | undefined {
  const raw = url.searchParams.get('t') || url.searchParams.get('start');
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    return parseInt(raw, 10);
  }
  const match = raw.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i);
  if (!match) return undefined;
  const h = parseInt(match[1] || '0', 10);
  const m = parseInt(match[2] || '0', 10);
  const s = parseInt(match[3] || '0', 10);
  const total = h * 3600 + m * 60 + s;
  return total > 0 ? total : undefined;
}

export function extractYouTubeId(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] || '';
    return YOUTUBE_ID_RE.test(id) ? id : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const v = url.searchParams.get('v');
    if (v && YOUTUBE_ID_RE.test(v)) return v;
    const parts = url.pathname.split('/').filter(Boolean);
    if (
      parts.length >= 2 &&
      (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'v')
    ) {
      return YOUTUBE_ID_RE.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export function extractGoogleDriveFileId(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'drive.google.com' && host !== 'docs.google.com') return null;

  const fileMatch = url.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{15,64})/);
  if (fileMatch) return fileMatch[1];

  const ucId = url.searchParams.get('id');
  if (ucId && DRIVE_ID_RE.test(ucId)) return ucId;

  return null;
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function inferMimeTypeFromUrl(pathname: string): string | undefined {
  const lower = pathname.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.ogv') || lower.endsWith('.ogg')) return 'video/ogg';
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  return undefined;
}

function getFileNameFromPath(pathname: string, fallback: string): string {
  const seg = pathname.split('/').filter(Boolean).pop();
  if (!seg) return fallback;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function parseVideoUrl(input: string, ownerSlot: DeviceSlot): ParseVideoInputResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: 'Paste a YouTube link, Google Drive link, or direct video URL.' };
  }

  const normalizedInput = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)
    ? trimmed
    : trimmed.startsWith('//')
      ? `https:${trimmed}`
      : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    return { ok: false, error: 'Enter a valid video URL (for example youtu.be/... or https://...).' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http:// and https:// video links are supported.' };
  }

  // 1. YouTube
  const ytId = extractYouTubeId(parsed);
  if (ytId) {
    const startSec = parseYouTubeStartTime(parsed);
    return {
      ok: true,
      startSec,
      source: {
        id: makeSourceId('yt'),
        type: 'youtube',
        url: `https://www.youtube.com/watch?v=${ytId}`,
        youtubeId: ytId,
        title: `YouTube · ${ytId}`,
        ownerSlot,
      },
    };
  }

  // 2. Google Drive sharing URL
  const driveId = extractGoogleDriveFileId(parsed);
  if (driveId) {
    return {
      ok: true,
      source: {
        id: makeSourceId('gd'),
        type: 'gdrive',
        url: `https://drive.google.com/file/d/${driveId}/view`,
        driveFileId: driveId,
        title: 'Google Drive Video',
        ownerSlot,
        drivePreviewFallback: true,
      },
    };
  }

  // 3. HLS stream (.m3u8)
  if (HLS_EXTENSION.test(parsed.pathname + parsed.search)) {
    return {
      ok: true,
      source: {
        id: makeSourceId('hls'),
        type: 'hls',
        url: parsed.toString(),
        title: getFileNameFromPath(parsed.pathname, 'HLS Stream'),
        mimeType: 'application/vnd.apple.mpegurl',
        ownerSlot,
      },
    };
  }

  // 4. Direct video file URL
  if (DIRECT_VIDEO_EXTENSIONS.test(parsed.pathname + parsed.search)) {
    return {
      ok: true,
      source: {
        id: makeSourceId('dir'),
        type: 'direct',
        url: parsed.toString(),
        title: getFileNameFromPath(parsed.pathname, 'Direct Video'),
        mimeType: inferMimeTypeFromUrl(parsed.pathname),
        ownerSlot,
      },
    };
  }

  // 5. Reject known non-direct streaming webpages with an explicit explanation
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const matchedPlatform = KNOWN_NON_DIRECT_HOSTS.find((h) => host === h || host.endsWith(`.${h}`));
  if (matchedPlatform) {
    return {
      ok: false,
      error: `${matchedPlatform} webpages cannot be embedded or streamed directly. Use a YouTube link, Google Drive video, direct .mp4/.webm/.m3u8 URL, or a local file.`,
    };
  }

  // 6. Reject plain webpage roots/HTML routes honestly
  const looksLikeHtmlPage =
    parsed.pathname === '/' || /\.(html?|php|aspx?|jsp)$/i.test(parsed.pathname);
  if (looksLikeHtmlPage) {
    return {
      ok: false,
      error:
        'That link looks like a webpage, not a video file. Paste a direct .mp4, .webm, .mov, .mkv, or .m3u8 URL, a YouTube link, or a Google Drive video link.',
    };
  }

  // Unknown path without extension: reject clearly so we don't falsely claim every webpage plays
  return {
    ok: false,
    error:
      'Unsupported link format. Supported sources: direct video URLs (.mp4, .webm, .mov, .mkv, .m3u8), YouTube links, Google Drive links, or local device files.',
  };
}

export function describeSourceType(source: VideoSource): string {
  switch (source.type) {
    case 'youtube':
      return 'YouTube';
    case 'gdrive':
      return source.drivePreviewFallback ? 'Drive preview' : 'Google Drive';
    case 'hls':
      return 'HLS stream';
    case 'direct':
      return 'Direct stream';
    case 'local':
      return 'Local P2P';
  }
}
