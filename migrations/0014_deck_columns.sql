-- Deck metadata columns for authenticated cloud deck management.
--
-- Adds format, colors (JSON array string), and card_count to the decks table.
-- These are populated by the new /api/decks authenticated CRUD routes.
-- Existing rows default to empty/0; card_count is recomputed on update.

ALTER TABLE decks ADD COLUMN format TEXT NOT NULL DEFAULT '';
ALTER TABLE decks ADD COLUMN colors TEXT NOT NULL DEFAULT '[]';
ALTER TABLE decks ADD COLUMN card_count INTEGER NOT NULL DEFAULT 0;
