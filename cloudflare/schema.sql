-- Cloudflare Durable Object SQLite schema for TwoStream (ONE permanent private room)
CREATE TABLE IF NOT EXISTS devices (
  slot TEXT PRIMARY KEY CHECK (slot IN ('A', 'B')),
  token_hash TEXT NOT NULL,
  paired_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS room_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source_json TEXT,
  is_playing INTEGER NOT NULL DEFAULT 0,
  position_sec REAL NOT NULL DEFAULT 0,
  anchor_server_time_ms INTEGER NOT NULL,
  playback_rate REAL NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT
);
