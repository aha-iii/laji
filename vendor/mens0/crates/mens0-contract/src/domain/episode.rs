use serde::{Deserialize, Serialize};

use super::coverage::CoverageRef;

/// 陈述性 **情景** 记忆：一次 session / 任务的叙事与 coverage，默认 inject 权重低于 semantic。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Episode {
    pub id: String,
    pub workspace_id: String,
    pub session_root_run_id: String,
    pub title: String,
    pub narrative: String,
    pub coverage: Vec<CoverageRef>,
    pub files_changed: Vec<String>,
    pub outcome_excerpt: String,
    pub created_at_ms: i64,
    pub revoked: bool,
}
