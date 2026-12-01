-- Deck public sharing
--
-- Adds two columns to the decks table:
--   is_public  — 0=private (default), 1=public (anyone with link can view)
--   slug       — optional URL slug for vanity share links
--
-- Share URL pattern: ?share=<username>/<slug>
-- Public read endpoint: GET /api/shared/:username/:slug

ALTER TABLE decks ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0;
ALTER TABLE decks ADD COLUMN slug TEXT;

-- Unique slug per owner (device_id = user_id for authenticated users)
CREATE UNIQUE INDEX IF NOT EXISTS idx_decks_user_slug
  ON decks(device_id, slug) WHERE slug IS NOT NULL;

-- Fast lookup of all public decks (for browse/recent)
CREATE INDEX IF NOT EXISTS idx_decks_public
  ON decks(is_public, updated_at) WHERE is_public = 1;
