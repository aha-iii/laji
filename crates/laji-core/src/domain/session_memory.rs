//! 跨 Agent 工作区会话摘要：同一 workspace 内各 chat session 的结构化记忆行。
//!
//! 对应 SQLite `workspace_session_summaries`；由 runtime 在 Run 终态写入，
//! 由 context 引擎在**新 session**（`parent_run_id = None`）首轮注入 L0。

use serde::{Deserialize, Serialize};

use super::run::RunStatus;

/// 一个 chat session（`parent_run_id` 链的根 Run）在工作区内的最新摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSessionSummary {
    /// Session 根 Run id（`parent_run_id` 链顶端）。
    pub session_root_run_id: String,
    /// Canonical workspace 根路径（与 `runs.workspace_root` 一致）。
    pub workspace_root: String,
    /// 该 session 最近一次 Root Run id。
    pub latest_run_id: String,
    /// 首条 user prompt 截断标题。
    pub title: String,
    pub status: RunStatus,
    /// 相对 workspace 的变更路径（去重、字典序）。
    pub files_changed: Vec<String>,
    /// 末条 assistant 正文摘录；空 = 无可用输出。
    pub outcome_excerpt: String,
    /// 该 session 内 Root Run 轮数（含续聊 turn）。
    pub turn_count: u32,
    pub updated_at_ms: i64,
    /// 结论（批次 A 新增列；旧库为 NULL）。
    #[serde(default)]
    pub conclusion: Option<String>,
    /// 覆盖度 JSON（批次 A 新增列；旧库为 NULL）。
    #[serde(default)]
    pub coverage_json: Option<String>,
    /// 覆盖度说明（批次 A 新增列；旧库为 NULL）。
    #[serde(default)]
    pub coverage_note: Option<String>,
    /// 标题判别串（批次 A 新增列；旧库为 NULL）。
    #[serde(default)]
    pub title_discriminator: Option<String>,
}
