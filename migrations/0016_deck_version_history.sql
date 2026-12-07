-- Migration 0016: Deck version history
-- Adds deck_commit and deck_branch tables for git-model versioning.
-- Migration 0017 (deck_match_result) is defined in design but ships with phase 2.

CREATE TABLE IF NOT EXISTS deck_commit (
  id           TEXT    PRIMARY KEY,                    -- UUID v4
  deck_id      TEXT    NOT NULL,
  branch_name  TEXT    NOT NULL,                       -- denormalised; fast per-branch log
  parent_id    TEXT,                                   -- self-ref; NULL = root commit
  author_id    TEXT    NOT NULL,                       -- better-auth user.id
  message      TEXT    NOT NULL DEFAULT '',
  decklist     TEXT    NOT NULL,                       -- full Arena-format snapshot
  content_hash TEXT    NOT NULL,                       -- SHA-256 (see design doc)
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (deck_id)   REFERENCES decks(id)   ON DELETE CASCADE,
  FOREIGN KEY (parent_id) REFERENCES deck_commit(id)
);

CREATE TABLE IF NOT EXISTS deck_branch (
  deck_id        TEXT    NOT NULL,
  name           TEXT    NOT NULL,                     -- 'main', 'aggro-variant', …
  head_commit_id TEXT    NOT NULL,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (deck_id, name),
  FOREIGN KEY (deck_id)
    REFERENCES decks(id)        ON DELETE CASCADE,
  FOREIGN KEY (head_commit_id)
    REFERENCES deck_commit(id)
);

-- Track which branch the user is currently on per deck.
ALTER TABLE decks ADD COLUMN active_branch TEXT NOT NULL DEFAULT 'main';

CREATE INDEX IF NOT EXISTS idx_dc_deck_branch
  ON deck_commit(deck_id, branch_name, created_at);
CREATE INDEX IF NOT EXISTS idx_dc_parent
  ON deck_commit(parent_id);
CREATE INDEX IF NOT EXISTS idx_dc_hash
  ON deck_commit(content_hash);
CREATE INDEX IF NOT EXISTS idx_db_deck
  ON deck_branch(deck_id);
