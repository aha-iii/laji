-- Cross-agent workspace session memory: one row per chat session (session_root_run_id).
-- Updated when a root Run reaches a terminal state; injected into L0 for new sessions.

CREATE TABLE IF NOT EXISTS workspace_session_summaries (
  session_root_run_id  TEXT PRIMARY KEY,
  workspace_root       TEXT NOT NULL,
  latest_run_id        TEXT NOT NULL,
  title                TEXT NOT NULL,
  status               INTEGER NOT NULL,
  files_changed_json   TEXT NOT NULL DEFAULT '[]',
  outcome_excerpt      TEXT NOT NULL DEFAULT '',
  turn_count           INTEGER NOT NULL DEFAULT 1,
  updated_at_ms        INTEGER NOT NULL,
  FOREIGN KEY (latest_run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_session_summaries_ws_time
  ON workspace_session_summaries(workspace_root, updated_at_ms DESC);
