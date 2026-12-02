-- Context Plane V2：压缩归档与剪枝原文外置（可恢复审计 / UI uncompact）。
--
-- compaction_archives  一次 LLM/机械压缩前被替换的中间段 + 摘要全文 + 压缩前全量 messages 快照。
-- pruned_tool_blobs    ToolResultPruner 剪枝前的 tool 输出全文（按 run_id + call_id + hash 去重）。

CREATE TABLE IF NOT EXISTS compaction_archives (
  compaction_id          TEXT PRIMARY KEY,
  run_id                 TEXT NOT NULL,
  created_at_ms          INTEGER NOT NULL,
  -- 压缩前完整 messages（JSON 数组）；供 uncompact / 审计回放。
  messages_before_json   TEXT NOT NULL,
  -- 被摘要替换的 middle 段（task_user+1 .. cut）。
  replaced_middle_json   TEXT NOT NULL,
  -- 写入 [Conversation summary] 的摘要正文（含 marker 外层的 summary 段）。
  summary_text           TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_compaction_archives_run ON compaction_archives(run_id);

CREATE TABLE IF NOT EXISTS pruned_tool_blobs (
  run_id           TEXT NOT NULL,
  call_id          TEXT NOT NULL,
  original_hash    TEXT NOT NULL,
  content          TEXT NOT NULL,
  created_at_ms    INTEGER NOT NULL,
  PRIMARY KEY (run_id, call_id, original_hash),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_pruned_tool_blobs_run ON pruned_tool_blobs(run_id);
