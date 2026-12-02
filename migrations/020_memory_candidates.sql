-- 记忆可用化「批次 A」：候选项队列 + 情景摘要扩展列。
-- memory_profile_candidates 承载从会话/规则抽取的候选记忆，按 (candidate_key, status) 幂等去重。
-- 字段语义：
--   lane   ∈ auto_promote | tentative | queue
--   status ∈ pending | accepted | rejected | superseded | auto_promoted | expired
--   kind   ∈ assistant_behavior | preference | fact | other
--   source ∈ rule | llm
--   evidence_json 形如 [{"session_id":..,"summary_line":..,"ts":..}]
CREATE TABLE memory_profile_candidates (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_key     TEXT    NOT NULL,
  namespace         TEXT    NOT NULL,
  content           TEXT    NOT NULL,
  kind              TEXT    NOT NULL,
  scope             TEXT    NOT NULL,
  confidence        REAL    NOT NULL,
  source            TEXT    NOT NULL,
  lane              TEXT    NOT NULL,
  status            TEXT    NOT NULL,
  rationale         TEXT,
  evidence_json     TEXT    NOT NULL DEFAULT '[]',
  evidence_count    INTEGER NOT NULL DEFAULT 0,
  seen_count        INTEGER NOT NULL DEFAULT 1,
  source_session_id TEXT,
  promoted_entry_id TEXT,
  supersedes        INTEGER REFERENCES memory_profile_candidates(id),
  reject_reason     TEXT,
  induction_run_id  TEXT,
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL,
  decided_at_ms     INTEGER
);
CREATE UNIQUE INDEX ux_mpc_key        ON memory_profile_candidates(candidate_key, status);
CREATE INDEX        ix_mpc_queue      ON memory_profile_candidates(status, created_at_ms DESC);
CREATE INDEX        ix_mpc_namespace  ON memory_profile_candidates(namespace, status);

-- 情景摘要扩展列；老库升上来时为 NULL，读取端一律当 None。
ALTER TABLE workspace_session_summaries ADD COLUMN conclusion          TEXT;
ALTER TABLE workspace_session_summaries ADD COLUMN coverage_json       TEXT;
ALTER TABLE workspace_session_summaries ADD COLUMN coverage_note       TEXT;
ALTER TABLE workspace_session_summaries ADD COLUMN title_discriminator TEXT;
