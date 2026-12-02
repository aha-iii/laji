//! 本地规划：Plan 模式仍由 Loop + `ModelClient` 只读调查后产出 `## Plan`。

use async_trait::async_trait;
use laji_core::{
    AgentError, AgentResult, ExternalPlanRequest, ExternalPlanResponse, PlannerClient,
};

#[derive(Debug, Default)]
pub struct LocalPlanner;

#[async_trait]
impl PlannerClient for LocalPlanner {
    fn backend_name(&self) -> &'static str {
        "local"
    }

    fn handles_externally(&self) -> bool {
        false
    }

    async fn generate_plan(&self, _req: &ExternalPlanRequest) -> AgentResult<ExternalPlanResponse> {
        Err(AgentError::Other(
            "local planner does not implement external generate_plan".into(),
        ))
    }
}
