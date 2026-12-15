use serde::{Deserialize, Serialize};

/// `workspace_meta` 行：巩固调度与 session 计数。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceMeta {
    pub workspace_id: String,
    pub last_consolidate_ms: i64,
    pub sessions_since_consolidate: u32,
    /// Laji Run 终态 extract 游标；与 `SessionStore` event seq 对齐。
    pub last_extract_event_seq: u64,
}

impl WorkspaceMeta {
    pub fn empty(workspace_id: impl Into<String>) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            last_consolidate_ms: 0,
            sessions_since_consolidate: 0,
            last_extract_event_seq: 0,
        }
    }
}
