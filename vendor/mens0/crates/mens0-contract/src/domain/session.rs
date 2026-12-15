use serde::{Deserialize, Serialize};

use super::coverage::CoverageRef;

/// Laji Run 终态 `CommitSession` 载荷；不含全量 messages。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitSessionRequest {
    pub workspace_id: String,
    pub session_root_run_id: String,
    pub title: String,
    pub narrative: String,
    pub coverage: Vec<CoverageRef>,
    pub files_changed: Vec<String>,
    pub outcome_excerpt: String,
    /// 可选：同步写入一条 SessionDigest semantic。
    pub digest_line: Option<String>,
}
