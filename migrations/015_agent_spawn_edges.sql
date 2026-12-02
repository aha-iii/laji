-- Sub-agent spawn graph: parent/child edges and job metadata.

CREATE TABLE IF NOT EXISTS agent_spawn_edges (
  child_run_id     TEXT PRIMARY KEY,
  parent_run_id    TEXT NOT NULL,
  root_run_id      TEXT NOT NULL,
  depth            INTEGER NOT NULL,
  parent_call_id   TEXT,
  spawn_mode       TEXT NOT NULL,
  kind             TEXT NOT NULL,
  description      TEXT,
  task             TEXT NOT NULL,
  status           TEXT NOT NULL,
  created_at_ms    INTEGER NOT NULL,
  finished_at_ms   INTEGER,
  delivered_at_ms  INTEGER,
  FOREIGN KEY (child_run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_ase_parent ON agent_spawn_edges(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_ase_root ON agent_spawn_edges(root_run_id);
CREATE INDEX IF NOT EXISTS idx_ase_status ON agent_spawn_edges(status);
