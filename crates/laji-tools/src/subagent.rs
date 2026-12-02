//! `builtin:subagent`：委派子 Run；`mode=sync|async`（`async_subagent` / `spawn_subagent` 为兼容别名）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    current_run, AgentError, AgentResult, RunStatus, SubagentExecutionMode, SubagentService, Tool,
    ToolDefinition, ToolInvocationResult, ToolKind,
};
use laji_subagent::{format_async_started, format_sync_outcome, ui_description};

use crate::subagent_common::{parameters_schema, parse_spawn_args};
use crate::{err_output, ok_output};

pub struct SubagentTool;

pub const SUBAGENT_TOOL: &str = "builtin:subagent";
/// Deprecated alias; same as `subagent` with default `mode=sync`.
pub const SPAWN_SUBAGENT_TOOL: &str = "builtin:spawn_subagent";

pub(crate) async fn invoke_subagent_spawn(
    arguments_json: &str,
    forced_mode: Option<SubagentExecutionMode>,
) -> AgentResult<ToolInvocationResult> {
    let mut req = match parse_spawn_args(arguments_json) {
        Ok(r) => r,
        Err(e) => return Ok(err_output(e)),
    };
    if let Some(mode) = forced_mode {
        req.mode = mode;
    }
    let Some(svc) = current_run().and_then(|c| c.subagent) else {
        return Ok(err_output(
            "sub-agents are not available in this run (nesting limit reached or not enabled); do the work directly",
        ));
    };

    match req.execution_mode() {
        laji_core::SubagentSpawnMode::Sync => {
            let outcome = match svc.spawn_sync(req.clone()).await {
                Ok(o) => o,
                Err(AgentError::Tool(msg)) => return Ok(err_output(msg)),
                Err(e) => return Err(e),
            };
            let body = format_sync_outcome(
                &outcome.child_run_id,
                req.kind,
                outcome.status,
                &outcome.summary,
            );
            if outcome.status == RunStatus::Completed {
                Ok(ok_output(body))
            } else {
                Ok(err_output(body))
            }
        }
        laji_core::SubagentSpawnMode::Detached => {
            let outcome = match svc.spawn_async(req.clone()).await {
                Ok(o) => o,
                Err(AgentError::Tool(msg)) => return Ok(err_output(msg)),
                Err(e) => return Err(e),
            };
            Ok(ok_output(format_async_started(
                &outcome.child_run_id,
                req.kind,
                &ui_description(&req),
            )))
        }
    }
}

#[async_trait]
impl Tool for SubagentTool {
    fn name(&self) -> &str {
        SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Delegate a self-contained task to a sub-agent. Set mode=sync to block until done (default), or mode=async for detached background run (use wait_subagent / list_subagents to manage). kind=explore for read-only research; kind=general for edits under your approval mode. The sub-agent does not see this conversation.".into(),
            parameters_schema: parameters_schema(),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        invoke_subagent_spawn(arguments_json, None).await
    }
}

/// Legacy tool name → sync spawn (`mode` defaults to sync).
pub struct SpawnSubagentAliasTool;

#[async_trait]
impl Tool for SpawnSubagentAliasTool {
    fn name(&self) -> &str {
        SPAWN_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        let mut def = SubagentTool.definition();
        def.name = SPAWN_SUBAGENT_TOOL.into();
        def.description = format!(
            "Deprecated alias for {SUBAGENT_TOOL} (mode=sync). {}",
            def.description
        );
        def
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        invoke_subagent_spawn(arguments_json, Some(SubagentExecutionMode::Sync)).await
    }
}
