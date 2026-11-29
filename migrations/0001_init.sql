-- Spellscape API schema v1
-- device_id: 16-char hex generated client-side, stored in localStorage
-- link_code: 6-char uppercase code for cross-device pairing

CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,          -- 16-char hex device_id
  created_at  INTEGER NOT NULL,          -- Unix ms
  linked_to   TEXT                       -- id of the "primary" device in a link pair
);

CREATE TABLE IF NOT EXISTS link_codes (
  code        TEXT PRIMARY KEY,          -- 6-char uppercase code
  device_id   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL           -- Unix ms (codes expire in 10 min)
);

CREATE TABLE IF NOT EXISTS cards_owned (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL,
  card_name   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE(device_id, card_name)
);

CREATE TABLE IF NOT EXISTS decks (
  id          TEXT PRIMARY KEY,          -- UUID v4
  device_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_device  ON cards_owned(device_id);
CREATE INDEX IF NOT EXISTS idx_decks_device  ON decks(device_id);
CREATE INDEX IF NOT EXISTS idx_link_expires  ON link_codes(expires_at);
