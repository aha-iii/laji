-- 记忆归纳作业水位：跨重启持久化 `InductionWatermark`。
-- 字段语义与 `laji_runtime::InductionWatermark` 一一对应；workspace_id 为工作区键。
CREATE TABLE IF NOT EXISTS memory_induction_watermark (
    workspace_id  TEXT PRIMARY KEY NOT NULL,
    last_run_ms   INTEGER NOT NULL DEFAULT 0,
    runs_today    INTEGER NOT NULL DEFAULT 0,
    day_start_ms  INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL DEFAULT 0
);
