-- 子 agent 与 Todo 事件。
-- kind：与 protobuf RunKind 对齐（0=root，1=subagent）；ListRuns 默认只返回 root。
-- todos_json：最近一次 builtin:update_todos 的完整列表（JSON 数组，元素 {id, content, status}）；NULL = 从未调用。
ALTER TABLE runs ADD COLUMN kind INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN todos_json TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_kind_created ON runs(kind, created_at_ms DESC);
