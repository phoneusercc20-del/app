/**
 * TwoStream — Open Room Cloudflare Worker + Durable Object (SQLite) backend.
 * No pairing code or verification required — anyone with the link can enter.
 * Zero video bytes pass through this Worker.
 */

export interface Env {
  ROOM_DO: DurableObjectNamespace;
  ALLOWED_ORIGIN?: string;
  TURN_URL?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
}

function randomViewerId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `u-${Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGIN ? origin === env.ALLOWED_ORIGIN : Boolean(origin);
  if (!allowed || !origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  };
}

function json(data: unknown, status: number, req: Request, env: Env): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(req, env),
    },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req, env) });
    }
    const id = env.ROOM_DO.idFromName('primary-room');
    const stub = env.ROOM_DO.get(id);
    return stub.fetch(req);
  },
};

export class RoomDurableObject implements DurableObject {
  private sql: SqlStorage;
  private env: Env;
  private stateObj: DurableObjectState;

  constructor(state: DurableObjectState, env: Env) {
    this.stateObj = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_state (
        id INTEGER PRIMARY KEY,
        source_json TEXT,
        is_playing INTEGER NOT NULL DEFAULT 0,
        position_sec REAL NOT NULL DEFAULT 0,
        anchor_server_time_ms INTEGER NOT NULL,
        playback_rate REAL NOT NULL DEFAULT 1,
        seq INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT
      );
    `);
    const existing = this.sql.exec('SELECT id FROM room_state WHERE id = 1').toArray();
    if (existing.length === 0) {
      this.sql.exec(
        'INSERT INTO room_state (id, source_json, is_playing, position_sec, anchor_server_time_ms, playback_rate, seq, updated_by) VALUES (1, NULL, 0, 0, ?, 1, 0, NULL)',
        Date.now()
      );
    }
  }

  private getRoomState() {
    const row = this.sql.exec('SELECT * FROM room_state WHERE id = 1').one() as Record<string, any>;
    return {
      source: row.source_json ? JSON.parse(String(row.source_json)) : null,
      isPlaying: Boolean(row.is_playing),
      positionSec: Number(row.position_sec || 0),
      anchorServerTimeMs: Number(row.anchor_server_time_ms || Date.now()),
      playbackRate: Number(row.playback_rate || 1),
      seq: Number(row.seq || 0),
      updatedBy: (row.updated_by as string | null) || null,
    };
  }

  private getConnectedSlots(): string[] {
    const set = new Set<string>();
    for (const ws of this.stateObj.getWebSockets()) {
      const tags = this.stateObj.getTags(ws);
      if (tags[0]) set.add(tags[0]);
    }
    return Array.from(set);
  }

  private broadcast(msg: unknown): void {
    const text = JSON.stringify(msg);
    for (const ws of this.stateObj.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // ignore dropped sockets
      }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const now = Date.now();

    if (url.pathname === '/api/health') {
      return json({ ok: true, roomLocked: false, connected: this.getConnectedSlots().length }, 200, req, this.env);
    }

    if (url.pathname === '/api/status') {
      return json(
        {
          paired: true,
          slot: 'open',
          roomLocked: false,
          hasActiveCode: false,
          codeExpiresAt: null,
          connectedSlots: this.getConnectedSlots(),
          roomState: this.getRoomState(),
        },
        200,
        req,
        this.env
      );
    }

    if (url.pathname === '/api/state') {
      return json(
        {
          state: this.getRoomState(),
          serverTimeMs: now,
          connectedSlots: this.getConnectedSlots(),
        },
        200,
        req,
        this.env
      );
    }

    if (url.pathname === '/api/command' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { slot?: string; command?: Record<string, any> } | null;
      const msg = body?.command;
      const slot = typeof body?.slot === 'string' && body.slot.length <= 40 ? body.slot : 'http';
      if (!msg || typeof msg.type !== 'string') {
        return json({ error: 'Invalid command payload.' }, 400, req, this.env);
      }
      const cur = this.getRoomState();
      if (msg.type === 'play' || msg.type === 'pause' || msg.type === 'seek') {
        const isPlaying =
          msg.type === 'play' ? true : msg.type === 'pause' ? false : typeof msg.isPlaying === 'boolean' ? msg.isPlaying : cur.isPlaying;
        const pos = typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec) ? Math.max(0, msg.positionSec) : cur.positionSec;
        const seq = cur.seq + 1;
        this.sql.exec(
          'UPDATE room_state SET is_playing = ?, position_sec = ?, anchor_server_time_ms = ?, seq = ?, updated_by = ? WHERE id = 1',
          isPlaying ? 1 : 0,
          pos,
          now,
          seq,
          slot
        );
        const nextState = this.getRoomState();
        this.broadcast({ type: 'state', state: nextState, serverTimeMs: now });
        return json({ state: nextState, serverTimeMs: now }, 200, req, this.env);
      }
      if (msg.type === 'set_source') {
        const seq = cur.seq + 1;
        const sourceJson = msg.source ? JSON.stringify({ ...msg.source, ownerSlot: slot }) : null;
        const pos = typeof msg.startPositionSec === 'number' ? Math.max(0, msg.startPositionSec) : 0;
        this.sql.exec(
          'UPDATE room_state SET source_json = ?, is_playing = ?, position_sec = ?, anchor_server_time_ms = ?, playback_rate = 1, seq = ?, updated_by = ? WHERE id = 1',
          sourceJson,
          msg.autoPlay && msg.source ? 1 : 0,
          pos,
          now,
          seq,
          slot
        );
        const nextState = this.getRoomState();
        this.broadcast({ type: 'state', state: nextState, serverTimeMs: now });
        return json({ state: nextState, serverTimeMs: now }, 200, req, this.env);
      }
      return json({ error: 'Unsupported command.' }, 400, req, this.env);
    }

    if (url.pathname === '/api/rtc-config') {
      const iceServers: RTCIceServer[] = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ];
      if (this.env.TURN_URL && this.env.TURN_USERNAME && this.env.TURN_CREDENTIAL) {
        iceServers.push({
          urls: this.env.TURN_URL,
          username: this.env.TURN_USERNAME,
          credential: this.env.TURN_CREDENTIAL,
        });
      }
      return json({ iceServers }, 200, req, this.env);
    }

    if (url.pathname === '/ws' && req.headers.get('Upgrade') === 'websocket') {
      const slot = randomViewerId();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.stateObj.acceptWebSocket(server, [slot]);
      server.send(
        JSON.stringify({
          type: 'welcome',
          slot,
          serverTimeMs: now,
          connectedSlots: this.getConnectedSlots(),
          roomLocked: false,
          state: this.getRoomState(),
        })
      );
      this.broadcast({ type: 'presence', connectedSlots: this.getConnectedSlots(), roomLocked: false });
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const slot = this.stateObj.getTags(ws)[0];
    if (!slot) return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const now = Date.now();
    const cur = this.getRoomState();

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', clientSentAt: msg.clientSentAt, serverTimeMs: now }));
      return;
    }
    if (msg.type === 'sync_request') {
      ws.send(JSON.stringify({ type: 'state', state: cur, serverTimeMs: now }));
      return;
    }
    if (msg.type === 'signal') {
      for (const peer of this.stateObj.getWebSockets()) {
        if (this.stateObj.getTags(peer)[0] !== slot) {
          try {
            peer.send(JSON.stringify({ type: 'signal', from: slot, payload: msg.payload }));
          } catch {
            // ignore
          }
        }
      }
      return;
    }
    if (msg.type === 'play' || msg.type === 'pause' || msg.type === 'seek') {
      const isPlaying =
        msg.type === 'play' ? true : msg.type === 'pause' ? false : typeof msg.isPlaying === 'boolean' ? msg.isPlaying : cur.isPlaying;
      const pos = typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec) ? Math.max(0, msg.positionSec) : cur.positionSec;
      const seq = cur.seq + 1;
      this.sql.exec(
        'UPDATE room_state SET is_playing = ?, position_sec = ?, anchor_server_time_ms = ?, seq = ?, updated_by = ? WHERE id = 1',
        isPlaying ? 1 : 0,
        pos,
        now,
        seq,
        slot
      );
      this.broadcast({ type: 'state', state: this.getRoomState(), serverTimeMs: now });
      return;
    }
    if (msg.type === 'set_source') {
      const seq = cur.seq + 1;
      const sourceJson = msg.source ? JSON.stringify({ ...msg.source, ownerSlot: slot }) : null;
      const pos = typeof msg.startPositionSec === 'number' ? Math.max(0, msg.startPositionSec) : 0;
      this.sql.exec(
        'UPDATE room_state SET source_json = ?, is_playing = ?, position_sec = ?, anchor_server_time_ms = ?, playback_rate = 1, seq = ?, updated_by = ? WHERE id = 1',
        sourceJson,
        msg.autoPlay && msg.source ? 1 : 0,
        pos,
        now,
        seq,
        slot
      );
      this.broadcast({ type: 'state', state: this.getRoomState(), serverTimeMs: now });
    }
  }

  async webSocketClose(): Promise<void> {
    this.broadcast({
      type: 'presence',
      connectedSlots: this.getConnectedSlots(),
      roomLocked: false,
    });
  }
}
