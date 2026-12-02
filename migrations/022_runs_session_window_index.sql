-- 侧栏会话窗口按工作区独立后，每个工作区各取最新 N 个会话根。
-- 部分索引让 `parent_run_id IS NULL` 的扫描按 (workspace_root, created_at_ms DESC) 有序，
-- 服务 `list_runs_by_session` 的 ROW_NUMBER() OVER (PARTITION BY workspace_root ...)。
CREATE INDEX IF NOT EXISTS idx_runs_workspace_session
  ON runs(workspace_root, created_at_ms DESC)
  WHERE parent_run_id IS NULL;
