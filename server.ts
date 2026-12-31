import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createEmptyRoomState,
  type ClientMessage,
  type DeviceSlot,
  type RoomPlaybackState,
  type ServerMessage,
  type VideoSource,
} from './src/shared/protocol';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const ROOM_STATE_FILE = path.resolve(process.cwd(), process.env.ROOM_STATE_PATH || 'data/room-state.json');

interface PersistedRoom {
  roomState: RoomPlaybackState;
}

function loadRoom(): PersistedRoom {
  try {
    if (fs.existsSync(ROOM_STATE_FILE)) {
      const raw = fs.readFileSync(ROOM_STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedRoom>;
      return {
        roomState: parsed.roomState || createEmptyRoomState(),
      };
    }
  } catch (err) {
    console.error('[TwoStream] Failed to read persisted state, starting fresh:', err);
  }
  return {
    roomState: createEmptyRoomState(),
  };
}

let room: PersistedRoom = loadRoom();

function persistRoom(): void {
  try {
    const dir = path.dirname(ROOM_STATE_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${ROOM_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(room, null, 2), 'utf8');
    fs.renameSync(tmp, ROOM_STATE_FILE);
  } catch (err) {
    console.error('[TwoStream] Failed to persist room state:', err);
  }
}

function sanitizeVideoSource(raw: unknown, ownerSlot: DeviceSlot): VideoSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const type = input.type;
  if (type !== 'youtube' && type !== 'gdrive' && type !== 'direct' && type !== 'hls' && type !== 'local') {
    return null;
  }
  const id = typeof input.id === 'string' && input.id.length <= 120 ? input.id : `src-${Date.now()}`;
  const title = typeof input.title === 'string' ? input.title.slice(0, 180) : 'Untitled video';

  let safeUrl: string | undefined;
  if (typeof input.url === 'string' && input.url.length <= 2048) {
    try {
      const parsed = new URL(input.url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        safeUrl = parsed.toString();
      }
    } catch {
      return null;
    }
  }

  const youtubeId =
    typeof input.youtubeId === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(input.youtubeId)
      ? input.youtubeId
      : undefined;
  const driveFileId =
    typeof input.driveFileId === 'string' && /^[a-zA-Z0-9_-]{15,64}$/.test(input.driveFileId)
      ? input.driveFileId
      : undefined;

  if (type === 'youtube' && !youtubeId) return null;
  if (type === 'gdrive' && !driveFileId) return null;
  if ((type === 'direct' || type === 'hls') && !safeUrl) return null;

  return {
    id,
    type,
    url: safeUrl,
    youtubeId,
    driveFileId,
    title,
    mimeType: typeof input.mimeType === 'string' ? input.mimeType.slice(0, 80) : undefined,
    sizeBytes:
      typeof input.sizeBytes === 'number' && Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0
        ? input.sizeBytes
        : undefined,
    durationSec:
      typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec >= 0
        ? input.durationSec
        : undefined,
    ownerSlot,
    drivePreviewFallback: typeof input.drivePreviewFallback === 'boolean' ? input.drivePreviewFallback : undefined,
  };
}

const activeSockets = new Map<DeviceSlot, WebSocket>();

function getConnectedSlots(): DeviceSlot[] {
  const slots: DeviceSlot[] = [];
  for (const [id, ws] of activeSockets.entries()) {
    if (ws.readyState === WebSocket.OPEN) {
      slots.push(id);
    }
  }
  return slots;
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(msg: ServerMessage): void {
  const serialized = JSON.stringify(msg);
  for (const ws of activeSockets.values()) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

function applyRoomCommand(
  slot: DeviceSlot,
  msg: ClientMessage
): { ok: true; state: RoomPlaybackState; serverTimeMs: number } | { ok: false; code: string; message: string } {
  const nowMs = Date.now();
  switch (msg.type) {
    case 'play': {
      const pos =
        typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
          ? Math.max(0, msg.positionSec)
          : room.roomState.positionSec;
      room.roomState = {
        ...room.roomState,
        isPlaying: true,
        positionSec: pos,
        anchorServerTimeMs: nowMs,
        seq: room.roomState.seq + 1,
        updatedBy: slot,
      };
      persistRoom();
      broadcast({ type: 'state', state: room.roomState, serverTimeMs: nowMs });
      return { ok: true, state: room.roomState, serverTimeMs: nowMs };
    }
    case 'pause': {
      const pos =
        typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
          ? Math.max(0, msg.positionSec)
          : room.roomState.positionSec;
      room.roomState = {
        ...room.roomState,
        isPlaying: false,
        positionSec: pos,
        anchorServerTimeMs: nowMs,
        seq: room.roomState.seq + 1,
        updatedBy: slot,
      };
      persistRoom();
      broadcast({ type: 'state', state: room.roomState, serverTimeMs: nowMs });
      return { ok: true, state: room.roomState, serverTimeMs: nowMs };
    }
    case 'seek': {
      const pos =
        typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
          ? Math.max(0, msg.positionSec)
          : room.roomState.positionSec;
      const nextPlaying =
        typeof msg.isPlaying === 'boolean' ? msg.isPlaying : room.roomState.isPlaying;
      room.roomState = {
        ...room.roomState,
        isPlaying: nextPlaying,
        positionSec: pos,
        anchorServerTimeMs: nowMs,
        seq: room.roomState.seq + 1,
        updatedBy: slot,
      };
      persistRoom();
      broadcast({ type: 'state', state: room.roomState, serverTimeMs: nowMs });
      return { ok: true, state: room.roomState, serverTimeMs: nowMs };
    }
    case 'rate': {
      const rate =
        typeof msg.playbackRate === 'number' && Number.isFinite(msg.playbackRate)
          ? Math.min(2, Math.max(0.5, msg.playbackRate))
          : 1;
      const pos =
        typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
          ? Math.max(0, msg.positionSec)
          : room.roomState.positionSec;
      room.roomState = {
        ...room.roomState,
        playbackRate: rate,
        positionSec: pos,
        anchorServerTimeMs: nowMs,
        seq: room.roomState.seq + 1,
        updatedBy: slot,
      };
      persistRoom();
      broadcast({ type: 'state', state: room.roomState, serverTimeMs: nowMs });
      return { ok: true, state: room.roomState, serverTimeMs: nowMs };
    }
    case 'set_source': {
      const nextSource = msg.source === null ? null : sanitizeVideoSource(msg.source, slot);
      if (msg.source !== null && !nextSource) {
        return { ok: false, code: 'invalid_source', message: 'Invalid video source.' };
      }
      const startPos =
        typeof msg.startPositionSec === 'number' && Number.isFinite(msg.startPositionSec)
          ? Math.max(0, msg.startPositionSec)
          : 0;
      room.roomState = {
        source: nextSource,
        isPlaying: Boolean(msg.autoPlay && nextSource),
        positionSec: startPos,
        anchorServerTimeMs: nowMs,
        playbackRate: 1,
        seq: room.roomState.seq + 1,
        updatedBy: slot,
      };
      persistRoom();
      broadcast({ type: 'state', state: room.roomState, serverTimeMs: nowMs });
      return { ok: true, state: room.roomState, serverTimeMs: nowMs };
    }
    default:
      return { ok: false, code: 'unsupported_command', message: 'Unsupported command.' };
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, connected: getConnectedSlots().length, roomLocked: false });
  });

  app.get('/api/status', (_req, res) => {
    res.json({
      paired: true,
      slot: 'open',
      roomLocked: false,
      hasActiveCode: false,
      codeExpiresAt: null,
      connectedSlots: getConnectedSlots(),
      roomState: room.roomState,
    });
  });

  // HTTP sync fallback endpoints (keeps playback synced even if proxies/carriers block WebSockets)
  app.get('/api/state', (_req, res) => {
    res.json({
      state: room.roomState,
      serverTimeMs: Date.now(),
      connectedSlots: getConnectedSlots(),
    });
  });

  app.post('/api/command', (req, res) => {
    const body = req.body as { slot?: string; command?: ClientMessage } | undefined;
    const command = body?.command;
    if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
      res.status(400).json({ error: 'Invalid command payload.' });
      return;
    }
    const slot = typeof body?.slot === 'string' && body.slot.length <= 40 ? body.slot : 'http';
    const result = applyRoomCommand(slot, command);
    if (!result.ok) {
      res.status(400).json({ error: result.message, code: result.code });
      return;
    }
    res.json({ state: result.state, serverTimeMs: result.serverTimeMs });
  });

  app.get('/api/rtc-config', (_req, res) => {
    const iceServers: RTCIceServer[] = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ];
    if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      iceServers.push({
        urls: process.env.TURN_URL,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      });
    }
    res.json({ iceServers });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      return;
    }
    if (pathname !== '/ws') {
      return;
    }
    const slot: DeviceSlot = `u-${crypto.randomBytes(4).toString('hex')}`;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, slot);
    });
  });

  wss.on('connection', (ws: WebSocket, _req: http.IncomingMessage, slot: DeviceSlot) => {
    activeSockets.set(slot, ws);

    const now = Date.now();
    sendJson(ws, {
      type: 'welcome',
      slot,
      serverTimeMs: now,
      connectedSlots: getConnectedSlots(),
      roomLocked: false,
      state: room.roomState,
    });

    broadcast({
      type: 'presence',
      connectedSlots: getConnectedSlots(),
      roomLocked: false,
    });

    ws.on('message', (data) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        sendJson(ws, { type: 'error', code: 'bad_json', message: 'Invalid message payload.' });
        return;
      }

      const nowMs = Date.now();

      if (msg.type === 'ping') {
        sendJson(ws, {
          type: 'pong',
          clientSentAt: typeof msg.clientSentAt === 'number' ? msg.clientSentAt : nowMs,
          serverTimeMs: nowMs,
        });
        return;
      }

      if (msg.type === 'sync_request') {
        sendJson(ws, {
          type: 'state',
          state: room.roomState,
          serverTimeMs: nowMs,
        });
        return;
      }

      if (msg.type === 'signal') {
        if (msg.payload && typeof msg.payload === 'object') {
          for (const [peerId, peer] of activeSockets.entries()) {
            if (peerId !== slot && peer.readyState === WebSocket.OPEN) {
              sendJson(peer, {
                type: 'signal',
                from: slot,
                payload: msg.payload,
              });
            }
          }
        }
        return;
      }

      const result = applyRoomCommand(slot, msg);
      if (!result.ok) {
        sendJson(ws, { type: 'error', code: result.code, message: result.message });
      }
    });

    ws.on('close', () => {
      if (activeSockets.get(slot) === ws) {
        activeSockets.delete(slot);
        broadcast({
          type: 'presence',
          connectedSlots: getConnectedSlots(),
          roomLocked: false,
        });
      }
    });

    ws.on('error', () => {
      if (activeSockets.get(slot) === ws) {
        activeSockets.delete(slot);
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: {
          server,
          path: '/__vite_hmr',
        },
        watch: process.env.ENABLE_HMR === 'true' ? {} : null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[TwoStream] Open room server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[TwoStream] Fatal startup error:', err);
  process.exit(1);
});
