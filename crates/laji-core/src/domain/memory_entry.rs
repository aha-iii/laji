//! 结构化记忆条目（Memory V2）：带来源与置信度，供 [`MemoryStore`](crate::MemoryStore) 持久化。

use serde::{Deserialize, Serialize};

/// 记忆来源；决定默认写入门控与注入分区。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemorySource {
    /// CLI 编辑或用户显式确认。
    UserConfirmed,
    /// 对话中用户原话自动提取。
    UserSaid,
    /// 工具结果 grounding。
    ToolResult,
    /// Run 结束 session 摘要。
    SessionDigest,
    /// 模型推断；默认禁止直写。
    Inferred,
    /// Derived by the memory consolidation pipeline.
    Reconsolidation,
}

impl MemorySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UserConfirmed => "user_confirmed",
            Self::UserSaid => "user_said",
            Self::ToolResult => "tool_result",
            Self::SessionDigest => "session_digest",
            Self::Inferred => "inferred",
            Self::Reconsolidation => "reconsolidation",
        }
    }

    pub fn default_confidence(self) -> f32 {
        match self {
            Self::UserConfirmed | Self::ToolResult => 1.0,
            Self::UserSaid => 0.8,
            Self::SessionDigest => 0.7,
            Self::Inferred => 0.5,
            Self::Reconsolidation => 0.85,
        }
    }

    /// 注入时视为 verified（高置信）分区。
    pub fn is_verified(self, confidence: f32, verified_threshold: f32) -> bool {
        confidence >= verified_threshold && !matches!(self, Self::Inferred | Self::Reconsolidation)
    }
}

/// 单条记忆；`content` 为单行要点（≤1024 字节）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryEntry {
    pub id: String,
    /// workspace 根路径 canonical 字符串，或 `__global__`。
    pub workspace_id: String,
    pub content: String,
    pub source: MemorySource,
    pub confidence: f32,
    pub created_at_ms: i64,
    pub supersedes: Option<String>,
    pub revoked: bool,
    /// 可选：关联 tool call（ToolResult 来源）。
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
}

/// 写入请求（工具 / CLI / digest 共用）。
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryWriteRequest {
    pub workspace_id: String,
    pub content: String,
    pub source: MemorySource,
    /// 覆盖默认置信度；`None` 用 source 默认值。
    pub confidence: Option<f32>,
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
    /// 模型 `remember` 带 `confirm=true` 且 TTY 已确认。
    pub user_confirmed_inferred: bool,
}

/// Run 终态 conversation extract 汇总（mens0 ingest 或 legacy）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MemoryIngestReport {
    pub facts_extracted: u32,
    pub facts_written: u32,
    pub duplicates: u32,
    pub rejected: u32,
}

/// 写入门控结果。
///
/// `Deferred` 与 `Rejected` 是两件事：**拒绝** = 这条不该进记忆；**挂起** = mens0 认为它与已有
/// 条目相似/冲突，已登记进 `belief_defer_queue` 等裁决，**尚未落库**。把挂起当拒绝，调用方
/// （模型 / CLI）会误以为内容不合规而反复重试或绕道，同时丢掉「该怎么办」的唯一线索。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoryWriteOutcome {
    Appended {
        id: String,
    },
    Duplicate {
        existing_id: String,
    },
    Rejected {
        reason: String,
    },
    Conflict {
        existing_id: String,
        reason: String,
    },
    /// 已挂起待裁决（mens0 `WriteOutcome::Deferred`）；`reason` 是给人/模型读的说明。
    Deferred {
        reason: String,
    },
}

/// 全局 workspace 键。
pub const GLOBAL_WORKSPACE_ID: &str = "__global__";
