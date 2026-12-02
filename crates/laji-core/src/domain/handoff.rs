//! 子任务派单包（父 Run → 子 agent）。
//!
//! 这是**单向**的：父 Run 在 `builtin:subagent` / `builtin:async_subagent` 时把任务、
//! 已知事实、约束与期望输出组装成 [`HandoffPack`]，作为子 agent 的初始上下文。
//!
//! 子 agent 的结论**不经过任何共享状态回流**——它就在 `SubagentOutcome.summary` 里，
//! 由 `builtin:subagent`（同步）或 `builtin:wait_subagent`（异步）直接作为工具结果
//! 返回给父 agent。这样「父读子结论」只有一条路径，不存在两处副本。

use serde::{Deserialize, Serialize};

/// 父 Run 显式交给子 agent 的一条事实。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffFact {
    pub key: String,
    pub value: String,
}

/// 派单包：子 agent 启动时的全部上下文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HandoffPack {
    /// 派给子 agent 的任务描述（= spawn 请求的 `task`）。
    pub goal: String,
    /// 父 Run 已经确认、子 agent 可直接复用的前提。
    pub facts: Vec<HandoffFact>,
    /// 硬约束（只读、不得改 X、必须用 Y 等）。
    pub constraints: Vec<String>,
    /// 期望的输出形态（自由文本描述）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema_hint: Option<String>,
}
