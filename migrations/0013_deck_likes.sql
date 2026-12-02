-- Deck likes
--
-- Stores per-device likes for public shared decks.
-- device_id is the anonymous device identifier (16-char hex from devices table).
-- One like per (deck_id, device_id) pair — toggle semantics in the API route.
--
-- Route: POST /api/shared/:username/:slug/like

CREATE TABLE IF NOT EXISTS deck_likes (
  deck_id    TEXT    NOT NULL,
  device_id  TEXT    NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (deck_id, device_id)
);

-- Fast aggregation: SELECT COUNT(*) FROM deck_likes WHERE deck_id = ?
CREATE INDEX IF NOT EXISTS idx_deck_likes_deck_id
  ON deck_likes(deck_id);
