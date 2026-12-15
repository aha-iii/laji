use serde::{Deserialize, Serialize};

/// 对话轮次（宿主 SessionStore → mens0 ingest；无 UI 类型依赖）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationTurn {
    pub role: String,
    pub content: String,
    pub tool_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestConversationRequest {
    pub workspace_id: String,
    pub run_id: String,
    /// 为 true 且轮次含 remember 工具时跳过 extract（与 Laji 一致）。
    pub skip_if_remember_tool: bool,
    pub turns: Vec<ConversationTurn>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IngestConversationReport {
    pub facts_extracted: u32,
    pub facts_written: u32,
    pub duplicates: u32,
    pub rejected: u32,
    pub entities_linked: u32,
}
