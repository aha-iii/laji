use serde::{Deserialize, Serialize};

/// 全局记忆 workspace 键；与 Laji `GLOBAL_WORKSPACE_ID` 语义一致。
pub const GLOBAL_WORKSPACE_ID: &str = "__global__";

/// 记忆来源；决定默认置信度、写入门控与 inject 分区。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemorySource {
    /// CLI / `remember` / 用户显式确认。
    UserConfirmed,
    /// 从用户原话规则抽取（可配置关闭）。
    UserSaid,
    /// 工具结果 grounding。
    ToolResult,
    /// Run 终态 session 摘要一行。
    SessionDigest,
    /// 模型推断；默认禁止直写。
    Inferred,
    /// 再巩固任务产出。
    Reconsolidation,
}

impl MemorySource {
    /// 未指定 `confidence` 时的默认值；见 `config.toml [memory.verified_threshold]` 分区。
    pub fn default_confidence(self) -> f32 {
        match self {
            Self::UserConfirmed | Self::ToolResult => 1.0,
            Self::UserSaid => 0.8,
            Self::SessionDigest => 0.7,
            Self::Inferred => 0.5,
            Self::Reconsolidation => 0.85,
        }
    }

    /// inject 时是否视为 verified 分区（与 `RecallPolicy.verified_threshold` 联动）。
    pub fn is_verified(self, confidence: f32, threshold: f32) -> bool {
        confidence >= threshold && !matches!(self, Self::Inferred | Self::Reconsolidation)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryProvenance {
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
}

/// 陈述性语义条目（单行事实）；content ≤1024 字节由写入门控保证。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SemanticEntry {
    pub id: String,
    pub workspace_id: String,
    pub content: String,
    pub source: MemorySource,
    pub confidence: f32,
    /// 写入时基准权重；衰减在 consolidate 刷新 `effective_weight`。
    pub base_weight: f32,
    pub effective_weight: f32,
    pub recall_count: u32,
    pub last_recalled_ms: i64,
    pub created_at_ms: i64,
    pub supersedes: Option<String>,
    pub revoked: bool,
    #[serde(default)]
    pub provenance: MemoryProvenance,
}
