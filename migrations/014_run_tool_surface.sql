-- Run 工具面：code | chat | creative（与 approval_mode 正交）。
ALTER TABLE runs ADD COLUMN tool_surface INTEGER NOT NULL DEFAULT 1;
