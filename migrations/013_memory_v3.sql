-- Memory V3: recall index + workspace extract/consolidate metadata.

CREATE TABLE IF NOT EXISTS memory_index (
    entry_id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    tokens_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    FOREIGN KEY (entry_id) REFERENCES memory_entries(id)
);

CREATE INDEX IF NOT EXISTS idx_memory_index_workspace
    ON memory_index (workspace_id);

CREATE TABLE IF NOT EXISTS memory_workspace_meta (
    workspace_id TEXT PRIMARY KEY NOT NULL,
    last_extract_event_seq INTEGER NOT NULL DEFAULT 0,
    last_consolidate_ms INTEGER NOT NULL DEFAULT 0,
    sessions_since_consolidate INTEGER NOT NULL DEFAULT 0
);
