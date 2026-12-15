//! Run 终态情景提交（mens0 `CommitSession` 载荷；Laji core 不依赖 mens0 crate）。

use serde::{Deserialize, Serialize};

/// Evidence 快照行；与 mens0 `CoverageRef` JSON 对齐。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionCoverageRef {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
}

/// Session 根 Run 终态摘要；由 [`persist_session_summary`](crate::session_digest::persist_session_summary) 组装。
#[derive(Debug, Clone)]
pub struct SessionEpisodeCommit {
    pub workspace_id: String,
    pub session_root_run_id: String,
    pub updated_at_ms: i64,
    pub title: String,
    pub narrative: String,
    pub files_changed: Vec<String>,
    pub outcome_excerpt: String,
    pub digest_line: Option<String>,
    pub coverage: Vec<SessionCoverageRef>,
}
