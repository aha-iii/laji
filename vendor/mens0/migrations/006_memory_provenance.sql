CREATE TABLE IF NOT EXISTS memory_write_provenance (
    record_id TEXT PRIMARY KEY,
    tool_name TEXT,
    tool_call_id TEXT
);
