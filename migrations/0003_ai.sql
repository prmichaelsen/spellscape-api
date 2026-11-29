-- Spellscape AI POC tables
--
-- ai_allowlist: users permitted to use AI features
-- ai_usage:     per-user monthly token/cost tracking

CREATE TABLE IF NOT EXISTS ai_allowlist (
  username  TEXT PRIMARY KEY,
  added_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  username                    TEXT    NOT NULL,
  month                       TEXT    NOT NULL,  -- 'YYYY-MM'
  input_tokens                INTEGER NOT NULL DEFAULT 0,
  output_tokens               INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd                    REAL    NOT NULL DEFAULT 0,
  request_count               INTEGER NOT NULL DEFAULT 0,
  updated_at                  INTEGER NOT NULL,
  PRIMARY KEY (username, month)
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_month ON ai_usage(month);
