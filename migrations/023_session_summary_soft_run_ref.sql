-- 会话摘要（结论层）脱离 runs 的生命周期。
--
-- 原来 `latest_run_id` 带 `REFERENCES runs(run_id)`：只要保留期删掉一轮，这条摘要就必须跟着
-- 灭（`delete_runs_cascade` 里先删摘要才敢删 runs），于是「时间线清 30 天、结论永久」在 schema
-- 层面不可实现。
--
-- 改成普通字符串引用：run 删了它只是悬空，没有任何查询按它 join（记忆面板与 L0 注入都只读
-- title / conclusion / outcome_excerpt 等列），所以悬空无害。会话列表来自 `runs`，不会因此多出
-- 幽灵条目。
--
-- 列必须与 `009` + `020` 的全部加起来一致：漏一列就是静默丢数据（`conclusion` 这几列正是
-- 「结论层」真正有用的部分）。
CREATE TABLE workspace_session_summaries_new (
  session_root_run_id  TEXT PRIMARY KEY,
  workspace_root       TEXT NOT NULL,
  latest_run_id        TEXT NOT NULL,
  title                TEXT NOT NULL,
  status               INTEGER NOT NULL,
  files_changed_json   TEXT NOT NULL DEFAULT '[]',
  outcome_excerpt      TEXT NOT NULL DEFAULT '',
  turn_count           INTEGER NOT NULL DEFAULT 1,
  updated_at_ms        INTEGER NOT NULL,
  conclusion           TEXT,
  coverage_json        TEXT,
  coverage_note        TEXT,
  title_discriminator  TEXT
);

INSERT OR REPLACE INTO workspace_session_summaries_new
  (session_root_run_id, workspace_root, latest_run_id, title, status,
   files_changed_json, outcome_excerpt, turn_count, updated_at_ms,
   conclusion, coverage_json, coverage_note, title_discriminator)
SELECT session_root_run_id, workspace_root, latest_run_id, title, status,
       files_changed_json, outcome_excerpt, turn_count, updated_at_ms,
       conclusion, coverage_json, coverage_note, title_discriminator
FROM workspace_session_summaries;

DROP TABLE workspace_session_summaries;

ALTER TABLE workspace_session_summaries_new RENAME TO workspace_session_summaries;

CREATE INDEX IF NOT EXISTS idx_workspace_session_summaries_ws_time
  ON workspace_session_summaries(workspace_root, updated_at_ms DESC);

-- `blob_sha` 上没有索引，`gc_orphan_blobs` 的 NOT EXISTS 子查询会退化成 files × blobs 全扫。
-- 库到 GB 级时这一步是 VACUUM 的前置，加个索引再跑。
CREATE INDEX IF NOT EXISTS idx_checkpoint_files_blob ON checkpoint_files(blob_sha);
