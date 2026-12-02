-- Memory V2: structured entries with provenance.
CREATE TABLE IF NOT EXISTS memory_entries (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 1.0,
    created_at_ms INTEGER NOT NULL,
    supersedes TEXT,
    revoked INTEGER NOT NULL DEFAULT 0,
    tool_name TEXT,
    tool_call_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_workspace
    ON memory_entries (workspace_id, revoked, created_at_ms DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_entries_active_content
    ON memory_entries (workspace_id, content)
    WHERE revoked = 0 AND supersedes IS NULL;
