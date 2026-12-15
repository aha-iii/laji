-- mens0: dual-path + episodic coverage + reconsolidation audit + procedural + defer.

CREATE TABLE IF NOT EXISTS semantic_entries (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    confidence REAL NOT NULL,
    base_weight REAL NOT NULL DEFAULT 1.0,
    effective_weight REAL NOT NULL DEFAULT 1.0,
    recall_count INTEGER NOT NULL DEFAULT 0,
    last_recalled_ms INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    supersedes TEXT,
    revoked INTEGER NOT NULL DEFAULT 0,
    tool_name TEXT,
    tool_call_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_semantic_workspace_active
    ON semantic_entries (workspace_id, revoked, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS semantic_index (
    entry_id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    tokens_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    FOREIGN KEY (entry_id) REFERENCES semantic_entries(id)
);

CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    session_root_run_id TEXT NOT NULL,
    title TEXT NOT NULL,
    narrative TEXT NOT NULL,
    coverage_json TEXT NOT NULL DEFAULT '[]',
    files_changed_json TEXT NOT NULL DEFAULT '[]',
    outcome_excerpt TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_episodes_workspace
    ON episodes (workspace_id, revoked, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS procedural_traces (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    run_id TEXT,
    success INTEGER NOT NULL,
    context_hash TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_procedural_skill
    ON procedural_traces (workspace_id, skill_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS belief_defer_queue (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    candidate_content TEXT NOT NULL,
    conflicts_with_id TEXT,
    reason TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reconsolidation_events (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    recall_query TEXT NOT NULL DEFAULT '',
    ops_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_meta (
    workspace_id TEXT PRIMARY KEY NOT NULL,
    last_consolidate_ms INTEGER NOT NULL DEFAULT 0,
    sessions_since_consolidate INTEGER NOT NULL DEFAULT 0
);
