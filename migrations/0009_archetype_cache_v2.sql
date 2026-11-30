-- Migration 0009: add missing columns to ai_archetype_cache.
--
-- The table was created before migration 0008 with an older schema
-- (game_plan, weaknesses, cached_at). The CREATE TABLE IF NOT EXISTS
-- in 0008 was a no-op because the table already existed. This migration
-- adds the columns the current code expects.
--
-- Old columns (game_plan, weaknesses, cached_at) are left intact; they
-- are unused by new code but harmless.

ALTER TABLE ai_archetype_cache ADD COLUMN macro_role TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_archetype_cache ADD COLUMN summary    TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_archetype_cache ADD COLUMN format     TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_archetype_cache ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
