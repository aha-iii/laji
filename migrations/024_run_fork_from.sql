-- 分叉来源：本 Run 是会话根，但上下文历史取自该 Run（与 parent_run_id 的「同会话续聊」区分）。
ALTER TABLE runs ADD COLUMN fork_from_run_id TEXT;
