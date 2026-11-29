-- Spellscape card cache + set model probes
--
-- cards_cache:      compact card rows fetched from Scryfall, one per card printing
-- set_model_probes: per-(model, set) knowledge probe result

CREATE TABLE IF NOT EXISTS cards_cache (
  id              TEXT PRIMARY KEY,  -- Scryfall card id (uuid)
  name            TEXT NOT NULL,
  mana_cost       TEXT,
  type_line       TEXT,
  oracle_text     TEXT,
  colors          TEXT,              -- JSON array, e.g. '["R","G"]'
  color_identity  TEXT,              -- JSON array
  legalities      TEXT,              -- JSON object {"standard":"legal",...}
  set_code        TEXT NOT NULL,
  released_at     TEXT NOT NULL      -- 'YYYY-MM-DD'
);

CREATE INDEX IF NOT EXISTS idx_cards_cache_set_code
  ON cards_cache(set_code);

CREATE INDEX IF NOT EXISTS idx_cards_cache_name
  ON cards_cache(name);

CREATE TABLE IF NOT EXISTS set_model_probes (
  model_id    TEXT NOT NULL,
  set_code    TEXT NOT NULL,
  score       REAL NOT NULL,         -- verified_names / 15
  status      TEXT NOT NULL,         -- 'KNOWN' (score>=0.80) or 'UNKNOWN'
  probed_at   INTEGER NOT NULL,
  PRIMARY KEY (model_id, set_code)
);
