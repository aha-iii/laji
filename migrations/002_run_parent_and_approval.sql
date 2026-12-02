-- 多轮会话与权限模式。
-- parent_run_id：本 Run 以该 Run 的消息历史为前缀；NULL = 新会话。
-- approval_mode：与 protobuf ApprovalMode 对齐（1=ask, 2=auto, 3=read_only）。
ALTER TABLE runs ADD COLUMN parent_run_id TEXT;
ALTER TABLE runs ADD COLUMN approval_mode INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
