-- Spellscape auth schema v1 (better-auth + passkeys)
--
-- better-auth core tables (user, session, account, verification)
-- plus passkey and webauthn_challenges for WebAuthn / FIDO2.
--
-- Note: better-auth uses camelCase for column names internally.
-- Using snake_case column names here to match better-auth's
-- SQLite schema output format.

-- ── better-auth core ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS user (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  email             TEXT UNIQUE,       -- nullable; passkey users have no email
  email_verified    INTEGER DEFAULT 0,
  image             TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  username          TEXT UNIQUE        -- username plugin: unique handle
);

CREATE TABLE IF NOT EXISTS session (
  id                TEXT PRIMARY KEY,
  expires_at        INTEGER NOT NULL,
  token             TEXT NOT NULL UNIQUE,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  ip_address        TEXT,
  user_agent        TEXT,
  user_id           TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS account (
  id                        TEXT PRIMARY KEY,
  account_id                TEXT NOT NULL,
  provider_id               TEXT NOT NULL,
  user_id                   TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  access_token              TEXT,
  refresh_token             TEXT,
  id_token                  TEXT,
  access_token_expires_at   INTEGER,
  refresh_token_expires_at  INTEGER,
  scope                     TEXT,
  password                  TEXT,       -- PBKDF2 hash for username+password
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL
);

-- Email verification tokens (not actively used; better-auth needs the table)
CREATE TABLE IF NOT EXISTS verification (
  id          TEXT PRIMARY KEY,
  identifier  TEXT NOT NULL,
  value       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER,
  updated_at  INTEGER
);

-- ── passkeys ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS passkeys (
  id          TEXT PRIMARY KEY,   -- base64url credential ID
  user_id     TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  public_key  TEXT NOT NULL,      -- base64url COSE public key
  counter     INTEGER NOT NULL DEFAULT 0,
  device_type TEXT,               -- 'platform' | 'cross-platform'
  backed_up   INTEGER DEFAULT 0,  -- 1 if the credential is backed up
  transports  TEXT,               -- JSON array of transport strings
  name        TEXT,               -- user-given device name (optional)
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id          TEXT PRIMARY KEY,   -- base64url challenge
  user_id     TEXT,               -- nullable (auth challenges: user unknown)
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- ── meta tables (for spellscape-meta Worker) ──────────────────────

CREATE TABLE IF NOT EXISTS meta_snapshots (
  id          TEXT PRIMARY KEY,   -- e.g. '2026-11-28'
  source_url  TEXT NOT NULL,
  fetched_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_decklists (
  id          TEXT PRIMARY KEY,   -- UUID
  snapshot_id TEXT NOT NULL REFERENCES meta_snapshots(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  archetype   TEXT,               -- assigned by AI archetype detector
  game_plan   TEXT,               -- two-line summary from AI
  key_cards   TEXT,               -- JSON array of card names
  weaknesses  TEXT,               -- JSON array
  text        TEXT NOT NULL,      -- raw decklist in Arena format
  created_at  INTEGER NOT NULL
);

-- ── indexes ───────────────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_session_user    ON session(user_id);
CREATE INDEX IF NOT EXISTS idx_session_token   ON session(token);
CREATE INDEX IF NOT EXISTS idx_account_user    ON account(user_id);
CREATE INDEX IF NOT EXISTS idx_passkeys_user   ON passkeys(user_id);
CREATE INDEX IF NOT EXISTS idx_webauthn_exp    ON webauthn_challenges(expires_at);
CREATE INDEX IF NOT EXISTS idx_meta_snap       ON meta_decklists(snapshot_id);
