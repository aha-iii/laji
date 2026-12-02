-- Run 级沙箱策略；与 approval_mode 正交。默认 1 = workspace_scoped。
ALTER TABLE runs ADD COLUMN sandbox_policy INTEGER NOT NULL DEFAULT 1;
