//! Loop 后端：默认 `standard` 委托现有 `execute_run_impl`；后续可增 code/minimal 等实现。

use async_trait::async_trait;
use laji_core::AgentResult;

use crate::events::RunEventWriter;
use crate::r#loop::{execute_run_impl, RunDeps, RunRequest};

/// Agent Loop 可替换后端；审批 / 事件 / checkpoint 语义由具体实现负责保持一致。
#[async_trait]
pub trait LoopBackend: Send + Sync {
    fn id(&self) -> &str;

    async fn execute(
        &self,
        run_id: &str,
        req: RunRequest,
        deps: RunDeps,
        writer: &mut RunEventWriter,
    ) -> AgentResult<()>;
}

/// 默认 Loop：现有 LLM ↔ Policy ↔ Tool 多轮状态机。
pub struct StandardLoopBackend;

#[async_trait]
impl LoopBackend for StandardLoopBackend {
    fn id(&self) -> &str {
        laji_core::DEFAULT_LOOP_BACKEND
    }

    async fn execute(
        &self,
        run_id: &str,
        req: RunRequest,
        deps: RunDeps,
        writer: &mut RunEventWriter,
    ) -> AgentResult<()> {
        execute_run_impl(run_id, req, deps, writer).await
    }
}
