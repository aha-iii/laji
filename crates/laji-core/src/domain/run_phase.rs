//! Run 内部阶段（`RunPhase`）：比对外 [`RunStatus`] 更细，供 Loop 编排、Hook 上下文与调试快照使用。
//!
//! 对外协议与 UI 仍只暴露 `RunStatus`；phase 不持久化到 SQLite。

/// Loop 内核当前所处的编排阶段。
///
/// 转换规则见 `laji-runtime` 的 `loop` 模块；插件 Hook 只读 phase，不可直接修改。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunPhase {
    /// Run 记录已创建，尚未进入首轮模型调用。
    Initializing,
    /// 某一轮 Turn 已开始（含压缩、拼上下文）。
    ExecutingTurn,
    /// 正在消费模型流式输出（token / tool_call delta）。
    StreamingModel,
    /// 模型一轮结束，正在对 tool_calls 做策略分类。
    ClassifyingTools,
    /// 正在执行工具批次（并发只读或串行写/执行）。
    ToolBatch,
    /// 等待用户 ApproveTool（工具或 Plan）。
    AwaitingApproval,
    /// Plan 模式：外部或本地 planner 生成计划中。
    PlanProposal,
    /// L4 对话压缩进行中。
    Compacting,
    /// 已进入终态或 Run 正在收尾。
    Terminal,
}

impl RunPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initializing => "initializing",
            Self::ExecutingTurn => "executing_turn",
            Self::StreamingModel => "streaming_model",
            Self::ClassifyingTools => "classifying_tools",
            Self::ToolBatch => "tool_batch",
            Self::AwaitingApproval => "awaiting_approval",
            Self::PlanProposal => "plan_proposal",
            Self::Compacting => "compacting",
            Self::Terminal => "terminal",
        }
    }
}
