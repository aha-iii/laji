//! 用户问题意图与路由决策（领域类型）。
//!
//! 与 [`super::tool_surface::ToolSurface`] 配合：客户端可显式指定工具面；
//! [`laji_intent::route_intent`] 在规则层 / LLM refine 结果之上解析 **有效工具面**，
//! 供 runtime 决定是否暴露仓库工具 schema。

use serde::{Deserialize, Serialize};

use crate::config::IntentRoutingSection;

use super::tool_surface::ToolSurface;

/// 路由输入；由 runtime 从 CreateRun + ContextHints + query_refine 组装。
#[derive(Debug, Clone, Copy)]
pub struct IntentRouteInput<'a> {
    /// 客户端请求的 tool surface（含 Unspecified）。
    pub requested_surface: ToolSurface,
    pub user_prompt: &'a str,
    /// true：存在 @ 路径、选区、打开文件、符号引用等——禁止 auto 降到 Chat。
    pub has_workspace_context: bool,
    /// true：空 prompt + 仅 media 附件（无 workspace 引用）——Vision 快路径。
    pub media_only_turn: bool,
    /// `query_refine` 输出的 intent 字符串。
    pub refine_intent: &'a str,
    pub refined_by_model: bool,
    /// Plan 模式：只读 / 提问 / 出计划的能力信封；不改写 intent，不锁定 ToolSurface。
    pub plan_mode: bool,
    /// 子 agent 深度；>0 时不改 surface（父任务上下文）。
    pub subagent_depth: u32,
    /// true：客户端 CreateRun 显式传了 `tool_surface`（非 0/AUTO）；false：由 intent 路由决定。
    pub client_surface_explicit: bool,
    pub config: &'a IntentRoutingSection,
}

/// 从用户 prompt / LLM refine 归纳出的任务意图（稳定字符串契约）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryIntent {
    /// 未分类或空 refine。
    Unspecified,
    /// 纯通用问答（算术、翻译、常识等），与仓库无关。
    General,
    /// 明确与当前代码仓库无关（天气、购物建议等）。
    OffRepo,
    /// 理解/解释代码或概念。
    Explain,
    /// 修复缺陷。
    Fix,
    /// 在代码库中定位。
    Find,
    /// 实现新功能。
    Implement,
    /// 重构。
    Refactor,
    /// 测试相关。
    Test,
    /// 规则层识别的代码工程任务（关键词 / 路径）。
    CodeTask,
    /// LLM refine 的兜底类。
    Other,
}

impl QueryIntent {
    /// 解析 refine / 事件中的 intent 字符串；未知值映射为 [`Self::Other`]。
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "" => Self::Unspecified,
            "general" => Self::General,
            "off_repo" | "off-repo" | "offrepo" => Self::OffRepo,
            "explain" => Self::Explain,
            "fix" => Self::Fix,
            "find" => Self::Find,
            "implement" => Self::Implement,
            "refactor" => Self::Refactor,
            "test" => Self::Test,
            "code_task" | "codetask" => Self::CodeTask,
            "other" => Self::Other,
            _ => Self::Other,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unspecified => "",
            Self::General => "general",
            Self::OffRepo => "off_repo",
            Self::Explain => "explain",
            Self::Fix => "fix",
            Self::Find => "find",
            Self::Implement => "implement",
            Self::Refactor => "refactor",
            Self::Test => "test",
            Self::CodeTask => "code_task",
            Self::Other => "other",
        }
    }

    /// 是否应优先走零工具 / Chat 面（无显式 @ 文件时）。
    ///
    /// [`Self::Explain`]：无 workspace 引用时的概念/现象解释；有 @ 时路由在更早阶段锁定 Code。
    pub fn prefers_zero_tool_surface(self) -> bool {
        matches!(self, Self::General | Self::OffRepo | Self::Explain)
    }

    /// 是否明确需要仓库工具（工程类 refine 意图）。
    ///
    /// [`Self::Explain`] 不在此列：纯概念/现象解释无 @ 上下文时应走 Chat；
    /// 带 workspace 引用时由 [`IntentRouteInput::has_workspace_context`] 锁定 Code。
    pub fn prefers_code_surface(self) -> bool {
        matches!(
            self,
            Self::Fix | Self::Find | Self::Implement | Self::Refactor | Self::Test | Self::CodeTask
        )
    }
}

/// 路由决策来源层级（可审计、可展示在 Context 侧栏）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentRouteTier {
    /// 未路由（disabled 或 passthrough）。
    Unspecified,
    /// 客户端 / CreateRun 显式 `tool_surface`。
    Explicit,
    /// 规则层（零 LLM）：算术、关键词、路径等。
    Rule,
    /// LLM query_refine 的 intent 字段。
    Llm,
    /// 规则 + LLM 合并（例如规则 general + LLM implement → 以 LLM 为准）。
    Merged,
}

impl IntentRouteTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unspecified => "",
            Self::Explicit => "explicit",
            Self::Rule => "rule",
            Self::Llm => "llm",
            Self::Merged => "merged",
        }
    }
}

/// 机器可读原因码；UI 可映射为中文说明。
pub type IntentRouteReason = &'static str;

/// 意图路由输出：runtime 据此应用工具面、省略索引预检索、选择 prompt 段。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntentRouteDecision {
    /// 客户端请求的 tool surface（未 resolve 前的语义保留为字符串）。
    pub requested_surface: ToolSurface,
    /// 本 Run 实际使用的 tool surface。
    pub effective_surface: ToolSurface,
    /// 合并后的意图。
    pub intent: QueryIntent,
    pub tier: IntentRouteTier,
    /// 可解释原因码列表（有序：优先级从高到低）。
    pub reasons: Vec<&'static str>,
    /// true：不注入 repo map / snippets 预检索，且不暴露 builtin 仓库工具。
    pub suppress_repo_tools: bool,
    /// true：在 Code 面仍保留工具时，追加 off-repo prompt 守卫（禁止 grep/read Substitute）。
    pub off_repo_prompt_guard: bool,
}

impl IntentRouteDecision {
    pub fn passthrough(requested: ToolSurface) -> Self {
        let resolved = requested.resolve();
        Self {
            requested_surface: requested,
            effective_surface: resolved,
            intent: QueryIntent::Unspecified,
            tier: IntentRouteTier::Explicit,
            reasons: vec!["routing_disabled"],
            suppress_repo_tools: resolved.is_zero_tool_surface(),
            off_repo_prompt_guard: false,
        }
    }
}
