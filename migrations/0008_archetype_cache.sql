-- Spellscape AI archetype detection cache
--
-- ai_archetype_cache: D1 cache of archetype results keyed by deck hash.
-- deck_hash is FNV-1a 32-bit of sorted "name:count" pairs from the mainboard.
-- key_cards is JSON array of card name strings.
-- Rows never expire — same deck hash always maps to the same archetype.

CREATE TABLE IF NOT EXISTS ai_archetype_cache (
  deck_hash   TEXT    PRIMARY KEY,
  archetype   TEXT    NOT NULL,
  macro_role  TEXT    NOT NULL,
  summary     TEXT    NOT NULL,
  key_cards   TEXT    NOT NULL,  -- JSON array of card names
  format      TEXT    NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
