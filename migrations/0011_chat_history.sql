-- Spellscape AI chat history
--
-- ai_chat_history: per-(username, deck_id) conversation history
--   messages  — JSON array of {role, content} objects (last ~20 turns)
--   summary   — optional running summary to prepend for context

CREATE TABLE IF NOT EXISTS ai_chat_history (
  username    TEXT NOT NULL,
  deck_id     TEXT NOT NULL,
  messages    TEXT NOT NULL DEFAULT '[]',
  summary     TEXT,
  updated_at  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (username, deck_id)
);
