//! Plan 模式：外部 planner 与计划交付。
//!
//! 计划即 Run 的终点：产出计划 → 落盘 → 发 `PlanProposed` → Run 正常 Completed。
//! 这里不再登记审批票据、不再等用户决定、也不在同一 Run 内续跑执行；
//! 「Build」由客户端拿计划正文另起一个新的执行 Run。

use std::path::Path;
use std::time::Instant;

use laji_core::{AgentError, AgentResult, ChatMessage, ExternalPlanRequest, RunBudget};
use laji_planner::format_planning_context;
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{AssistantDelta, DeltaKind, PlanProposed};
use tracing::info;

use crate::events::RunEventWriter;
use crate::plan::{extract_plan, PLAN_CALL_ID};

use super::approval_flow::finish_cancelled;
use super::deps::RunDeps;

/// Plan 流程结果：拒绝（Run 以 Cancelled 收场）或已交付计划（Run 正常 Completed）。
pub(crate) enum PlanFlowOutcome {
    Rejected,
    Delivered,
}

/// 外部 Planner（如 Cursor Cloud）一次性产出计划，再走与本地 Plan 相同的交付路径。
pub(crate) async fn run_external_plan(
    run_id: &str,
    user_prompt: &str,
    workspace: &Path,
    budget: &RunBudget,
    messages: &mut Vec<ChatMessage>,
    deadline: Instant,
    started: Instant,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<PlanFlowOutcome> {
    if deps.control.cancel.is_cancelled(run_id).await {
        return match finish_cancelled(run_id, deps, writer).await {
            Err(e) => Err(e),
            Ok(()) => Ok(PlanFlowOutcome::Rejected),
        };
    }
    if Instant::now() >= deadline {
        return Err(AgentError::BudgetExceeded(format!(
            "wall clock budget of {}s exceeded before external planner",
            budget.max_wall_seconds
        )));
    }

    let wall_timeout = deadline.saturating_duration_since(Instant::now());
    let context_document = format_planning_context(messages);
    let req = ExternalPlanRequest {
        task: user_prompt.to_string(),
        context_document,
        workspace_root: workspace.to_string_lossy().into_owned(),
        wall_timeout,
    };

    info!(
        run_id,
        backend = deps.planner.backend_name(),
        "external planner: generating plan"
    );
    let resp = deps.planner.generate_plan(&req).await?;
    let plan_raw = resp.plan_markdown.clone();

    writer
        .emit(Payload::AssistantDelta(AssistantDelta {
            text_delta: plan_raw.clone(),
            kind: DeltaKind::Text as i32,
        }))
        .await?;

    messages.push(ChatMessage::assistant(plan_raw.clone()));
    let plan = extract_plan(&plan_raw);
    let ctx = PlanContext { workspace };
    let outcome = resolve_plan(run_id, plan, &ctx, deps, writer).await?;
    info!(
        run_id,
        backend = %resp.planner_backend,
        external_agent = %resp.external_agent_id,
        wall_ms = started.elapsed().as_millis(),
        "external planner finished"
    );
    Ok(outcome)
}

/// Plan 交付所需的 Run 输入快照（只剩落盘所需的工作区）。
pub(crate) struct PlanContext<'a> {
    pub(crate) workspace: &'a Path,
}

/// 本次 Run 的祖先链（近 → 远）。改稿能就地改，靠的就是在链上找到上一份计划文件。
fn ancestor_run_ids(deps: &RunDeps, run_id: &str) -> Vec<String> {
    const MAX_DEPTH: usize = 32;
    let mut out = Vec::new();
    let mut cursor = deps
        .store
        .get_run(run_id)
        .ok()
        .and_then(|r| r.parent_run_id);
    while let Some(parent) = cursor {
        if out.len() >= MAX_DEPTH {
            break;
        }
        cursor = deps
            .store
            .get_run(&parent)
            .ok()
            .and_then(|r| r.parent_run_id);
        out.push(parent);
    }
    out
}

/// 交付计划：落盘草稿 → 发 `PlanProposed` → 返回 `Delivered`，由引擎把 Run 收尾为 Completed。
///
/// 这里**不等**任何决定：计划 Run 没有待审批可解，用户点 Build 时客户端会另起一个执行 Run。
/// 写盘失败 fail-closed：计划不是真实文件就不发 `PlanProposed`。
pub(crate) async fn resolve_plan(
    run_id: &str,
    plan_markdown: String,
    ctx: &PlanContext<'_>,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<PlanFlowOutcome> {
    if deps.control.cancel.is_cancelled(run_id).await {
        return match finish_cancelled(run_id, deps, writer).await {
            Err(e) => Err(e),
            Ok(()) => Ok(PlanFlowOutcome::Rejected),
        };
    }
    // 改稿不覆写也不新开：祖先 Run 里已经归档过计划，就就地改那一份（created_at 保留）。
    let ancestors = ancestor_run_ids(deps, run_id);
    let existing = crate::plan_archive::find_plan_for_runs(ctx.workspace, &ancestors);
    let plan_path = crate::plan_archive::archive_into(
        ctx.workspace,
        run_id,
        &plan_markdown,
        "draft",
        existing.as_deref(),
    )?;
    // 计划文件不进「文件变更」：它没有 checkpoint、回滚不了，也不该被撤销；
    // 它的对外呈现是「产物」清单 + 计划卡，两处已经够，补一条 FilesChanged 只会让同一份文件重复出现。
    writer
        .emit(Payload::PlanProposed(PlanProposed {
            call_id: PLAN_CALL_ID.to_string(),
            plan_markdown,
            plan_path,
        }))
        .await?;
    info!(run_id, "plan proposed; plan run ends here");
    Ok(PlanFlowOutcome::Delivered)
}
