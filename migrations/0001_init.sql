-- MaenExists pills schema.
-- Apply: wrangler d1 migrations apply maenexists --remote

CREATE TABLE pills (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- AUTOINCREMENT: ids are never reused, so #0042 is forever #0042
  body        TEXT    NOT NULL,
  source      TEXT    NOT NULL DEFAULT '',
  tags        TEXT    NOT NULL DEFAULT '[]',     -- JSON array of normalized tags
  is_private  INTEGER NOT NULL DEFAULT 0,
  embedding   BLOB,                              -- int8 vector (see src/core/retrieval/vector.ts)
  embed_model TEXT,
  created_at  INTEGER NOT NULL,                  -- unix ms
  updated_at  INTEGER NOT NULL
);

CREATE INDEX idx_pills_created ON pills (created_at DESC, id DESC);

-- corpus_version bumps on every write so each Worker isolate knows when its
-- in-memory search index is stale (one tiny read per search instead of a full scan).
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES ('corpus_version', '0');

CREATE TRIGGER pills_ai AFTER INSERT ON pills BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'corpus_version';
END;
CREATE TRIGGER pills_au AFTER UPDATE ON pills BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'corpus_version';
END;
CREATE TRIGGER pills_ad AFTER DELETE ON pills BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'corpus_version';
END;

-- Server-side sessions: the cookie holds a random token, we only store its SHA-256.
-- A DB leak therefore never yields a usable cookie, and sessions are revocable.
CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT ''
);

-- Persistent brute-force limiter (in-memory limits are useless across Worker isolates).
CREATE TABLE login_attempts (
  bucket       TEXT PRIMARY KEY,                 -- "ip:<addr>" or "global"
  count        INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
