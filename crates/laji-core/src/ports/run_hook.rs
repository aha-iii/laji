//! **Port**：Run 生命周期 Hook（插件 manifest `contributions.hooks`）。
//!
//! Hook 在 Loop 固定挂点同步/异步执行，可 Deny 工具或修改参数；**不能**替换 Run 状态机内核。
//! 高频路径（token 流、ToolOutputDelta）不经过 Hook。

use async_trait::async_trait;

use crate::domain::run_phase::RunPhase;
use crate::error::AgentResult;

/// Hook 挂载点；与 manifest `event` 字段字符串对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookEvent {
    RunStart,
    TurnStart,
    PreToolUse,
    PostToolUse,
    TurnEnd,
    RunStop,
    SubagentStart,
    SubagentStop,
}

impl HookEvent {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "run_start" | "on_run_start" => Some(Self::RunStart),
            "turn_start" | "on_turn_start" => Some(Self::TurnStart),
            "pre_tool_use" | "pretooluse" => Some(Self::PreToolUse),
            "post_tool_use" | "posttooluse" => Some(Self::PostToolUse),
            "turn_end" | "on_turn_end" => Some(Self::TurnEnd),
            "run_stop" | "on_stop" | "stop" => Some(Self::RunStop),
            "subagent_start" | "subagentstart" => Some(Self::SubagentStart),
            "subagent_stop" | "subagentstop" => Some(Self::SubagentStop),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::RunStart => "run_start",
            Self::TurnStart => "turn_start",
            Self::PreToolUse => "pre_tool_use",
            Self::PostToolUse => "post_tool_use",
            Self::TurnEnd => "turn_end",
            Self::RunStop => "run_stop",
            Self::SubagentStart => "subagent_start",
            Self::SubagentStop => "subagent_stop",
        }
    }
}

/// 传入 Hook 的只读上下文（JSON 序列化后写入插件 stdin）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct HookContext {
    pub event: HookEvent,
    pub phase: RunPhase,
    pub run_id: String,
    pub workspace_root: String,
    /// 当前轮次，从 1 起。
    pub turn: u32,
    pub tool_name: Option<String>,
    pub call_id: Option<String>,
    pub arguments_json: Option<String>,
    /// `post_tool_use` 时填充。
    pub tool_ok: Option<bool>,
    pub tool_output: Option<String>,
    /// `subagent_start` / `subagent_stop` 时填充。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_task: Option<String>,
    /// `run_stop`：模型本轮无 tool call 时的 assistant 正文预览（截断）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_text: Option<String>,
}

/// Hook 执行结果；默认 `Continue`。
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, Default)]
#[serde(rename_all = "snake_case", tag = "action", content = "data")]
pub enum HookOutcome {
    #[default]
    Continue,
    Deny {
        reason: String,
    },
    ModifyToolArgs {
        arguments_json: String,
    },
    InjectUserMessage {
        content: String,
    },
    Followup {
        user_message: String,
    },
}

/// 单条 Hook 实现（manifest 声明的外部命令或内置适配器）。
#[async_trait]
pub trait RunHook: Send + Sync {
    fn plugin_id(&self) -> &str;

    fn events(&self) -> &[HookEvent];

    /// 命令型 Hook 的自述：`(程序, 参数)`；非命令型（内置适配器）返回 `None`。
    ///
    /// 用途：`HookRunner` 在真正 `spawn` 之前拿它过安全闸门——
    /// 否则写一个 `.laji/hooks.toml` 就等于拿到**不受任何门控约束**的任意命令执行。
    fn command_line(&self) -> Option<(String, Vec<String>)> {
        None
    }

    async fn invoke(&self, ctx: &HookContext) -> AgentResult<HookOutcome>;
}
