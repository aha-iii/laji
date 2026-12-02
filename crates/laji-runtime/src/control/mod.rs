//! Run **控制面**（Command Ingress）：外部命令进入 Loop 的唯一语义入口。
//!
//! | 通道 | 方向 | 模块 |
//! |------|------|------|
//! | Command | 外部 → Run | `control`（本模块） |
//! | Hook | Loop ↔ 插件 | `hooks` |
//! | RunEvent | Run → 外部 | `events` |
//!
//! gRPC handler 应调用 [`RunControlPlane`]，避免直接触摸 `CancelRegistry` / `ApprovalRegistry`。

pub mod approval;
pub mod policy;

use laji_core::{AgentResult, RunCommand};
use laji_core::{ApprovalMode, SandboxPolicy};

pub use approval::{ApprovalRegistry, ApprovalTicket, Decision};
pub use policy::{PolicyOverride, PolicyRegistry};

use crate::events::{CancelRegistry, SuspendRegistry};

/// 聚合 Run 级控制原语：取消、挂起与审批。
#[derive(Clone, Default)]
pub struct RunControlPlane {
    pub cancel: CancelRegistry,
    pub suspend: SuspendRegistry,
    pub approvals: ApprovalRegistry,
    /// 运行中策略热切换（SetPolicy）。
    pub policy: PolicyRegistry,
}

impl RunControlPlane {
    pub fn new(cancel: CancelRegistry, approvals: ApprovalRegistry) -> Self {
        Self {
            cancel,
            suspend: SuspendRegistry::default(),
            approvals,
            policy: PolicyRegistry::default(),
        }
    }

    /// 将领域 [`RunCommand`] 投递到对应登记表。
    pub async fn dispatch(&self, command: RunCommand) -> AgentResult<ControlDispatchResult> {
        match command {
            RunCommand::Cancel { run_id } => {
                let signalled = self.cancel_run(&run_id).await;
                Ok(ControlDispatchResult::Cancel { signalled })
            }
            RunCommand::ApproveTool {
                run_id,
                call_id,
                decision,
            } => {
                let accepted = self.approve_tool(&run_id, &call_id, decision).await;
                Ok(ControlDispatchResult::ApproveTool { accepted })
            }
            RunCommand::SetPolicy {
                run_id,
                approval_mode,
                sandbox_policy,
                memory_mode,
                tool_picks,
            } => {
                self.policy
                    .set(
                        &run_id,
                        PolicyOverride {
                            approval_mode,
                            sandbox_policy,
                            memory_mode,
                            tool_picks,
                        },
                    )
                    .await;
                // 收紧方向：切到只读 / Plan 时，挂起的审批票据必须立刻按拒绝收尾 ——
                // 用户刚把权限收小，却让一个已弹出的写调用继续等着被批准，是安全漏洞。
                // 放宽方向（auto / debug）**不**自动批准：用户没点过「允许」，自动放行写操作是越权。
                if matches!(sandbox_policy, Some(SandboxPolicy::ReadOnly))
                    || matches!(
                        approval_mode,
                        Some(ApprovalMode::ReadOnly) | Some(ApprovalMode::Plan)
                    )
                {
                    self.approvals.deny_all(&run_id).await;
                }
                Ok(ControlDispatchResult::SetPolicy { applied: true })
            }
        }
    }

    pub async fn cancel_run(&self, run_id: &str) -> bool {
        self.cancel.cancel(run_id).await
    }

    pub async fn approve_tool(
        &self,
        run_id: &str,
        call_id: &str,
        decision: laji_core::ApprovalDecision,
    ) -> bool {
        self.approvals.resolve(run_id, call_id, decision).await
    }

    pub async fn register_on_spawn(&self, run_id: &str) {
        self.cancel.register(run_id).await;
        self.suspend.register(run_id).await;
    }

    pub async fn cleanup_run(&self, run_id: &str) {
        self.cancel.remove(run_id).await;
        self.suspend.remove(run_id).await;
        self.approvals.forget_run(run_id).await;
        self.policy.forget_run(run_id).await;
    }
}

/// `dispatch` 的结果摘要，供 gRPC 层映射响应。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlDispatchResult {
    Cancel { signalled: bool },
    ApproveTool { accepted: bool },
    SetPolicy { applied: bool },
}
