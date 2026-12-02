//! Loop 与 [`HookRunner`] 之间的薄适配：构造 [`HookContext`] 并解释 [`HookOutcome`]。

use laji_core::{
    AgentResult, HookContext, HookEvent, HookOutcome, ModelToolCall, RunPhase, SubagentIsolation,
    SubagentKind, SubagentSpawnMode, ToolInvocationResult,
};

use super::HookRunner;
use crate::RunDeps;

/// `pre_tool_use` / `post_tool_use` 对 Loop 的指令。
#[derive(Debug, Clone)]
pub enum HookToolAction {
    Continue,
    Deny(ToolInvocationResult),
    ModifyArgs(String),
}

pub async fn run_tool_hook(
    deps: &RunDeps,
    event: HookEvent,
    phase: RunPhase,
    run_id: &str,
    workspace_root: &str,
    turn: u32,
    tc: &ModelToolCall,
    tool_ok: Option<bool>,
    tool_output: Option<&str>,
) -> AgentResult<HookToolAction> {
    if deps.hooks.is_empty() {
        return Ok(HookToolAction::Continue);
    }
    let ctx = HookContext {
        event,
        phase,
        run_id: run_id.to_string(),
        workspace_root: workspace_root.to_string(),
        turn,
        tool_name: Some(tc.name.clone()),
        call_id: Some(tc.id.clone()),
        arguments_json: Some(tc.arguments_json.clone()),
        tool_ok,
        tool_output: tool_output.map(str::to_string),
        child_run_id: None,
        subagent_kind: None,
        spawn_mode: None,
        isolation: None,
        subagent_task: None,
        assistant_text: None,
    };
    match deps.hooks.run(&ctx).await? {
        HookOutcome::Continue => Ok(HookToolAction::Continue),
        HookOutcome::Deny { reason } => Ok(HookToolAction::Deny(denied(reason))),
        HookOutcome::ModifyToolArgs { arguments_json } => {
            Ok(HookToolAction::ModifyArgs(arguments_json))
        }
        HookOutcome::InjectUserMessage { .. } | HookOutcome::Followup { .. } => {
            Ok(HookToolAction::Continue)
        }
    }
}

pub async fn run_lifecycle_hook(
    deps: &RunDeps,
    event: HookEvent,
    phase: RunPhase,
    run_id: &str,
    workspace_root: &str,
    turn: u32,
) -> AgentResult<()> {
    if deps.hooks.is_empty() {
        return Ok(());
    }
    let ctx = HookContext {
        event,
        phase,
        run_id: run_id.to_string(),
        workspace_root: workspace_root.to_string(),
        turn,
        tool_name: None,
        call_id: None,
        arguments_json: None,
        tool_ok: None,
        tool_output: None,
        child_run_id: None,
        subagent_kind: None,
        spawn_mode: None,
        isolation: None,
        subagent_task: None,
        assistant_text: None,
    };
    let _ = deps.hooks.run(&ctx).await?;
    Ok(())
}

/// `run_stop` / Grind：Hook 返回 `followup` 或 `inject_user_message` 时续跑一轮。
pub async fn run_run_stop_followup(
    deps: &RunDeps,
    run_id: &str,
    workspace_root: &str,
    turn: u32,
    assistant_text: &str,
) -> AgentResult<Option<String>> {
    if deps.hooks.is_empty() || deps.runtime.max_grind_followups == 0 {
        return Ok(None);
    }
    let preview: String = assistant_text.chars().take(4000).collect();
    let ctx = HookContext {
        event: HookEvent::RunStop,
        phase: RunPhase::Terminal,
        run_id: run_id.to_string(),
        workspace_root: workspace_root.to_string(),
        turn,
        tool_name: None,
        call_id: None,
        arguments_json: None,
        tool_ok: None,
        tool_output: None,
        child_run_id: None,
        subagent_kind: None,
        spawn_mode: None,
        isolation: None,
        subagent_task: None,
        assistant_text: Some(preview),
    };
    match deps.hooks.run(&ctx).await? {
        HookOutcome::Followup { user_message } if !user_message.trim().is_empty() => {
            Ok(Some(user_message))
        }
        HookOutcome::InjectUserMessage { content } if !content.trim().is_empty() => {
            Ok(Some(content))
        }
        _ => Ok(None),
    }
}

pub async fn run_subagent_hook(
    deps: &RunDeps,
    event: HookEvent,
    parent_run_id: &str,
    workspace_root: &str,
    child_run_id: &str,
    kind: SubagentKind,
    mode: SubagentSpawnMode,
    isolation: SubagentIsolation,
    task: &str,
) -> AgentResult<()> {
    if deps.hooks.is_empty() {
        return Ok(());
    }
    let ctx = HookContext {
        event,
        phase: RunPhase::ToolBatch,
        run_id: parent_run_id.to_string(),
        workspace_root: workspace_root.to_string(),
        turn: 0,
        tool_name: None,
        call_id: None,
        arguments_json: None,
        tool_ok: None,
        tool_output: None,
        child_run_id: Some(child_run_id.to_string()),
        subagent_kind: Some(kind.as_str().to_string()),
        spawn_mode: Some(mode.as_str().to_string()),
        isolation: Some(isolation.as_str().to_string()),
        subagent_task: Some(task.to_string()),
        assistant_text: None,
    };
    let _ = deps.hooks.run(&ctx).await?;
    Ok(())
}

fn denied(msg: String) -> ToolInvocationResult {
    ToolInvocationResult {
        output_bytes: msg.len() as u32,
        output: msg,
        ok: false,
    }
}
