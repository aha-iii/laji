//! CLI / 测试用进程内 API（不经 gRPC）。

use std::path::PathBuf;
use std::sync::Arc;

use laji_context::ContextHints;
use laji_core::{
    validate_workspace_root, ApprovalDecision, ApprovalMode, ModelConfig, ModelRequest, RunBudget,
    SandboxPolicy, ToolSurface,
};
use laji_protocol::v1::RunEvent as ProtoRunEvent;
use laji_runtime::StartRunParams;
use tokio::sync::broadcast;

use crate::boot::{boot_host, BootError, BootOptions, Booted};
use crate::state::DaemonState;

pub struct HostPong {
    pub version: String,
    pub socket_path: String,
}

pub struct HostCreateRun {
    pub workspace_root: PathBuf,
    pub user_prompt: String,
    pub hints: ContextHints,
    pub budget: RunBudget,
    pub model: ModelConfig,
    pub approval_mode: ApprovalMode,
    pub sandbox_policy: SandboxPolicy,
    /// 会话记忆档位（`Inherit` = 跟随设置页默认）。
    pub memory_policy: laji_core::MemoryMode,
    pub parent_run_id: Option<String>,
    /// 分叉来源：历史取自该 Run，但本 Run 是会话根。
    pub fork_from_run_id: Option<String>,
    pub run_mode: i32,
    pub tool_surface: ToolSurface,
    pub expert: String,
}

/// 进程内 harness：持有 `DaemonState`，供 `laji run` 直接调用。
pub struct HostRuntime {
    booted: Booted,
}

impl HostRuntime {
    pub async fn boot(opts: BootOptions) -> Result<Self, BootError> {
        Ok(Self {
            booted: boot_host(opts).await?,
        })
    }

    pub fn state(&self) -> &Arc<DaemonState> {
        &self.booted.state
    }

    pub fn ping(&self) -> HostPong {
        HostPong {
            version: laji_protocol::VERSION.to_string(),
            socket_path: self.booted.state.endpoint_display(),
        }
    }

    /// 请求没指定沙箱时，用 `[security].file_scope` 里配的默认文件边界。
    ///
    /// 会话内的档位是**单次覆盖**：客户端一旦显式传了值就不再问设置页。只有
    /// `Unspecified`（含旧客户端不传该字段）才回落到设置里的默认值。
    fn effective_sandbox_policy(
        &self,
        requested: laji_core::SandboxPolicy,
    ) -> laji_core::SandboxPolicy {
        use laji_core::SandboxPolicy;
        use laji_security::FileScope;
        if requested != SandboxPolicy::Unspecified {
            return requested;
        }
        let engine = self.booted.state.security.get();
        let scope = engine.policy().map(|p| p.file_scope);
        match scope {
            Some(FileScope::ReadOnly) => SandboxPolicy::ReadOnly,
            Some(FileScope::Unrestricted) => SandboxPolicy::Unrestricted,
            _ => SandboxPolicy::WorkspaceScoped,
        }
    }

    pub async fn create_run(&self, req: HostCreateRun) -> Result<String, BootError> {
        let workspace = validate_workspace_root(req.workspace_root.to_string_lossy().as_ref())
            .map_err(|e| BootError::Msg(e.to_string()))?;
        let model = if req.model.model_id.is_empty() {
            let router = self.booted.state.executor.router.read().await;
            router
                .resolve_for_run(&ModelRequest::default(), req.approval_mode)
                .map_err(|e| BootError::Msg(e.to_string()))?
        } else {
            req.model
        };
        let sandbox_policy = self.effective_sandbox_policy(req.sandbox_policy);
        self.booted
            .state
            .executor
            .start_run(StartRunParams {
                workspace_root: workspace,
                user_prompt: req.user_prompt,
                hints: req.hints,
                budget: req.budget,
                model,
                approval_mode: req.approval_mode,
                sandbox_policy: sandbox_policy.effective(),
                memory_policy: req.memory_policy,
                parent_run_id: req.parent_run_id,
                fork_from_run_id: req.fork_from_run_id,
                preset: None,
                mcp_servers: Vec::new(),
                run_mode: req.run_mode,
                tool_surface: req.tool_surface,
                tool_surface_explicit: false,
                expert: req.expert,
                start_held: false,
                reject_when_no_slot: false,
                schedule_job_id: None,
                extra_tools: Vec::new(),
            })
            .await
            .map_err(|e| BootError::Msg(e.to_string()))
    }

    pub async fn subscribe(&self, run_id: &str) -> broadcast::Receiver<ProtoRunEvent> {
        self.booted.state.executor.bus.subscribe(run_id).await
    }

    pub async fn approve(
        &self,
        run_id: &str,
        call_id: &str,
        approved: bool,
        edited_plan: Option<String>,
    ) -> bool {
        let decision = ApprovalDecision::from_request(
            approved,
            edited_plan.as_deref().unwrap_or(""),
            "",
            "",
            false,
        );
        self.booted
            .state
            .executor
            .control
            .approve_tool(run_id, call_id, decision)
            .await
    }

    pub async fn cancel(&self, run_id: &str) -> bool {
        self.booted.state.executor.control.cancel_run(run_id).await
    }

    pub async fn shutdown(self) {
        self.booted.state.shutdown.notify_waiters();
        self.booted.mcp.shutdown().await;
    }
}
