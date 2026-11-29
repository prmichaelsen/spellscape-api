-- Add display_username column required by better-auth username plugin.
-- The plugin stores both a login username (username, used for lookups)
-- and a display version (display_username, preserves original casing).
-- Nullable so existing passkey-only users are unaffected.

ALTER TABLE user ADD COLUMN display_username TEXT;
