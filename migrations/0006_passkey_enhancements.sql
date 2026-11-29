-- Passkey enhancements: last_used tracking + anonymous device migration

-- last_used timestamp for passkeys (shown in account settings)
ALTER TABLE passkeys ADD COLUMN last_used INTEGER;

-- device_migrations: prevent re-migrating a device's anonymous data
CREATE TABLE IF NOT EXISTS device_migrations (
  device_id   TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  migrated_at INTEGER NOT NULL,
  decks_moved INTEGER NOT NULL DEFAULT 0,
  cards_moved INTEGER NOT NULL DEFAULT 0
);
