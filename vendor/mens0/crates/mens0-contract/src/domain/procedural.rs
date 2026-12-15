use serde::{Deserialize, Serialize};

/// 程序性记忆迹：记录 **用过哪个 skill**，不复制 SKILL 正文（SSOT 在 manifest）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProceduralTrace {
    pub id: String,
    pub workspace_id: String,
    pub skill_id: String,
    pub run_id: Option<String>,
    pub success: bool,
    pub context_hash: String,
    pub created_at_ms: i64,
}
