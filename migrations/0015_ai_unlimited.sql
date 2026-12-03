-- 0015_ai_unlimited.sql
-- Adds ai_unlimited flag to the user table.
-- When set to 1, the user bypasses all per-user and global AI caps.
-- Their usage still accumulates in ai_usage for cost visibility,
-- but does not count against the global daily KV cap so other
-- users cannot be blocked by their spending.

ALTER TABLE user ADD COLUMN ai_unlimited INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_user_ai_unlimited ON user(ai_unlimited)
  WHERE ai_unlimited = 1;
