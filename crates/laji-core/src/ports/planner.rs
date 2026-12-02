//! **Port**：外部规划器（Planner）。与 [`ModelClient`](super::model::ModelClient) 互补：
//! Loop 内逐步对话走模型；Plan 模式可选用 Cloud Planner 一次性产出 `## Plan`。

use std::time::Duration;

use async_trait::async_trait;

use crate::error::AgentResult;

/// 交给外部 Planner 的输入；由 runtime 从 PromptEnvelope / messages 组装。
#[derive(Debug, Clone)]
pub struct ExternalPlanRequest {
    pub task: String,
    /// 规则、动态上下文、历史摘要等（Markdown 纯文本）。
    pub context_document: String,
    pub workspace_root: String,
    pub wall_timeout: Duration,
}

/// 外部 Planner 产出；`plan_markdown` 须含或可解析为 `## Plan` 段。
#[derive(Debug, Clone)]
pub struct ExternalPlanResponse {
    pub plan_markdown: String,
    pub planner_backend: String,
    pub external_agent_id: String,
    pub external_run_id: String,
}

/// 可插拔规划后端；`handles_externally` 为 false 时 Loop 仍用本地 `ModelClient` 做 Plan。
#[async_trait]
pub trait PlannerClient: Send + Sync {
    fn backend_name(&self) -> &'static str;

    /// true = Plan 模式跳过本地模型轮次，直接调 [`generate_plan`](Self::generate_plan)。
    fn handles_externally(&self) -> bool;

    async fn generate_plan(&self, req: &ExternalPlanRequest) -> AgentResult<ExternalPlanResponse>;
}
