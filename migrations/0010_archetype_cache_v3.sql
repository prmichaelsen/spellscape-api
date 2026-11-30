-- Migration 0010: drop and recreate ai_archetype_cache with correct schema.
--
-- The table was originally created with legacy columns (game_plan, weaknesses,
-- cached_at) that are NOT NULL with no DEFAULT. Migration 0009 added the new
-- columns (macro_role, summary, format, created_at) but left the legacy NOT NULL
-- columns without defaults, causing INSERT OR REPLACE to fail (NOT NULL violation
-- on game_plan, weaknesses, cached_at when only the new columns are provided).
--
-- The table is a cache with no durable data — dropping it is safe. After this
-- migration the schema matches what the application code expects.

DROP TABLE IF EXISTS ai_archetype_cache;

CREATE TABLE ai_archetype_cache (
  deck_hash   TEXT    PRIMARY KEY,
  archetype   TEXT    NOT NULL,
  macro_role  TEXT    NOT NULL DEFAULT '',
  summary     TEXT    NOT NULL DEFAULT '',
  key_cards   TEXT    NOT NULL DEFAULT '[]',  -- JSON array of card names
  format      TEXT    NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT 0
);
