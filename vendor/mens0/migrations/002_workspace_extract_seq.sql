-- Laji extract 游标（与 SessionStore event seq 对齐；embedded 模式用）。
ALTER TABLE workspace_meta ADD COLUMN last_extract_event_seq INTEGER NOT NULL DEFAULT 0;
