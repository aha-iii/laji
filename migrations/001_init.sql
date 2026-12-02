CREATE TABLE IF NOT EXISTS runs (
  run_id          TEXT PRIMARY KEY,
  workspace_root  TEXT NOT NULL,
  user_prompt     TEXT NOT NULL,
  mode            INTEGER NOT NULL,
  status          INTEGER NOT NULL,
  created_at_ms   INTEGER NOT NULL,
  updated_at_ms   INTEGER NOT NULL,
  budget_json     TEXT NOT NULL,
  model_json      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id       TEXT NOT NULL,
  event_seq    INTEGER NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, event_seq),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE TABLE IF NOT EXISTS run_messages (
  run_id       TEXT NOT NULL,
  msg_index    INTEGER NOT NULL,
  role         TEXT NOT NULL,
  content_json TEXT NOT NULL,
  PRIMARY KEY (run_id, msg_index)
);

CREATE INDEX IF NOT EXISTS idx_runs_updated ON runs(updated_at_ms DESC);
