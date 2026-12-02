//! 工具与 Plan 审批等待（Command Ingress 的 Loop 侧落地）。

use std::time::Instant;

use laji_core::{AgentError, AgentResult, ModelToolCall, RunStatus};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{RunStatus as ProtoRunStatus, ToolApprovalRequested};
use tracing::warn;

use crate::control::Decision;
use crate::events::RunEventWriter;

use super::deps::RunDeps;

/// 策略要求审批时，随 `ApprovalRequested` 一起送 UI 的「为什么」。
///
/// `rule`（命中的具体条目）不进协议：它要么与命令/diff 重复，要么是机器码，只进审计。
pub(crate) struct ApprovalPrompt {
    pub(crate) reason: String,
    /// 命中来源，如 `security:egress`、`security:mcp_grant`、`policy:approval`；空 = 未知。
    pub(crate) source: String,
    /// 风险等级（`low` / `medium` / `high` / `critical`）；空 = 策略层无风险信息。
    pub(crate) risk: String,
}

/// 距审批截止的剩余秒数；已过截止则为 0（daemon 随后按拒绝收尾）。
fn remaining_secs(deadline: Instant) -> u32 {
    deadline
        .saturating_duration_since(Instant::now())
        .as_secs()
        .min(u32::MAX as u64) as u32
}

/// 进入 `AWAITING_APPROVAL`，等待 ApproveTool / 取消 / 截止时间；随后恢复 `EXECUTING`。
/// 返回 `(approved, edited_arguments_json)`；后者仅当用户提交了部分 hunk 等编辑时非空。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn await_approval(
    run_id: &str,
    tc: &ModelToolCall,
    prompt: &ApprovalPrompt,
    preview: String,
    deadline: Instant,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<(bool, Option<String>)> {
    let ticket = deps.control.approvals.register(run_id, &tc.id).await;
    deps.store
        .update_run_status(run_id, RunStatus::AwaitingApproval)?;
    writer.status(ProtoRunStatus::AwaitingApproval).await?;
    writer
        .emit(Payload::ApprovalRequested(ToolApprovalRequested {
            call_id: tc.id.clone(),
            tool_name: tc.name.clone(),
            arguments_json: tc.arguments_json.clone(),
            reason: prompt.reason.clone(),
            preview,
            source: prompt.source.clone(),
            risk: prompt.risk.clone(),
            timeout_secs: remaining_secs(deadline),
        }))
        .await?;

    let mut cancel_rx = deps.control.cancel.watch(run_id).await;
    let cancelled = async {
        match cancel_rx.as_mut() {
            Some(rx) => {
                while !*rx.borrow() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            }
            None => std::future::pending::<()>().await,
        }
    };

    let (approved, edited_args) = tokio::select! {
        d = ticket.decision() => match d {
            Some(Decision::Deny) => (false, None),
            Some(Decision::Approve) => (true, None),
            Some(Decision::EditArguments { arguments_json: json }) => (true, Some(json)),
            Some(Decision::Edit { .. }) => (true, None),
            Some(Decision::QuestionAnswer { .. }) => (true, None),
            None => (false, None),
        },
        _ = cancelled => {
            deps.control.approvals.forget(run_id, &tc.id).await;
            return finish_cancelled(run_id, deps, writer).await.map(|_| (false, None));
        }
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
            deps.control.approvals.forget(run_id, &tc.id).await;
            warn!(run_id, call_id = %tc.id, "approval timed out; treating as denied");
            (false, None)
        }
    };

    deps.store.update_run_status(run_id, RunStatus::Executing)?;
    writer.status(ProtoRunStatus::Executing).await?;
    Ok((approved, edited_args))
}

pub(crate) async fn finish_cancelled(
    run_id: &str,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<()> {
    deps.store.update_run_status(run_id, RunStatus::Cancelled)?;
    writer.status(ProtoRunStatus::Cancelled).await?;
    deps.control.cancel.remove(run_id).await;
    deps.tool_cancel.close(run_id).await;
    deps.control.approvals.forget_run(run_id).await;
    deps.bus.close_run(run_id).await;
    Err(AgentError::Cancelled)
}
