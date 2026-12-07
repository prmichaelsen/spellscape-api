-- Migration 0017: Deck match results
-- Attaches game results to deck commits for win-rate tracking.
-- source: 'manual' | 'arena-log' (log uploader is a separate feature)

CREATE TABLE IF NOT EXISTS deck_match_result (
  id                 TEXT    PRIMARY KEY,
  commit_id          TEXT    NOT NULL,
  content_hash       TEXT    NOT NULL,     -- secondary join path (arena-log future use)
  author_id          TEXT    NOT NULL,
  source             TEXT    NOT NULL,     -- 'manual' | 'arena-log'
  outcome            TEXT    NOT NULL,     -- 'win' | 'loss' | 'draw'
  opponent_archetype TEXT,
  match_date         INTEGER,              -- Unix epoch; NULL = use created_at
  created_at         INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (commit_id)
    REFERENCES deck_commit(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dmr_commit
  ON deck_match_result(commit_id);
CREATE INDEX IF NOT EXISTS idx_dmr_hash
  ON deck_match_result(content_hash);
CREATE INDEX IF NOT EXISTS idx_dmr_author
  ON deck_match_result(author_id);
