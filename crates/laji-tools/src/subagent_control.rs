//! 子 agent 控制工具：wait / list / cancel。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    current_run, AgentError, AgentResult, RunStatus, SubagentJobStatus, SubagentListFilter,
    SubagentService, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};
use laji_subagent::format_sync_outcome;
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

pub const WAIT_SUBAGENT_TOOL: &str = "builtin:wait_subagent";
pub const LIST_SUBAGENTS_TOOL: &str = "builtin:list_subagents";
pub const CANCEL_SUBAGENT_TOOL: &str = "builtin:cancel_subagent";
pub const SUSPEND_SUBAGENT_TOOL: &str = "builtin:suspend_subagent";
pub const RESUME_SUBAGENT_TOOL: &str = "builtin:resume_subagent";
pub const SEND_SUBAGENT_TOOL: &str = "builtin:send_subagent";

pub struct WaitSubagentTool;

#[derive(Deserialize)]
struct WaitArgs {
    child_run_id: String,
}

#[async_trait]
impl Tool for WaitSubagentTool {
    fn name(&self) -> &str {
        WAIT_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Block until a detached sub-agent run finishes and return its summary."
                .into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "child_run_id": { "type": "string", "description": "Child run id from async_subagent" }
                },
                "required": ["child_run_id"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: WaitArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        let outcome = match svc.wait(args.child_run_id.trim()).await {
            Ok(o) => o,
            Err(AgentError::Tool(msg)) => return Ok(err_output(msg)),
            Err(e) => return Err(e),
        };
        let body = format_sync_outcome(
            &outcome.child_run_id,
            laji_core::SubagentKind::Explore,
            outcome.status,
            &outcome.summary,
        );
        if outcome.status == RunStatus::Completed {
            Ok(ok_output(body))
        } else {
            Ok(err_output(body))
        }
    }
}

pub struct ListSubagentsTool;

#[derive(Deserialize)]
struct ListArgs {
    #[serde(default)]
    status: Option<String>,
}

#[async_trait]
impl Tool for ListSubagentsTool {
    fn name(&self) -> &str {
        LIST_SUBAGENTS_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "List sub-agents spawned by this run.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["running", "suspended", "completed", "failed", "cancelled", "all"],
                        "description": "Filter by status; default all"
                    }
                }
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: ListArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        let Some(ctx) = current_run() else {
            return Ok(err_output("no run context"));
        };
        let status_filter = args.status.as_deref().and_then(parse_status_filter);
        let jobs = match svc.list(SubagentListFilter {
            parent_run_id: ctx.run_id.clone(),
            status: status_filter,
        }) {
            Ok(j) => j,
            Err(AgentError::Tool(msg)) => return Ok(err_output(msg)),
            Err(e) => return Err(e),
        };
        if jobs.is_empty() {
            return Ok(ok_output("No sub-agents match the filter.".into()));
        }
        let mut lines = Vec::new();
        for j in jobs {
            lines.push(format!(
                "- {} [{}] {} ({:?}, {})",
                j.child_run_id,
                j.kind.as_str(),
                j.description,
                j.status,
                j.spawn_mode.as_str()
            ));
        }
        Ok(ok_output(lines.join("\n")))
    }
}

pub struct CancelSubagentTool;

#[derive(Deserialize)]
struct CancelArgs {
    child_run_id: String,
}

#[async_trait]
impl Tool for CancelSubagentTool {
    fn name(&self) -> &str {
        CANCEL_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Cancel a running or suspended sub-agent.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "child_run_id": { "type": "string" }
                },
                "required": ["child_run_id"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: CancelArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        match svc.cancel(args.child_run_id.trim()).await {
            Ok(()) => Ok(ok_output(format!(
                "cancelled sub-agent {}",
                args.child_run_id.trim()
            ))),
            Err(AgentError::Tool(msg)) => Ok(err_output(msg)),
            Err(e) => Err(e),
        }
    }
}

pub struct SuspendSubagentTool;

#[derive(Deserialize)]
struct SuspendArgs {
    child_run_id: String,
}

#[async_trait]
impl Tool for SuspendSubagentTool {
    fn name(&self) -> &str {
        SUSPEND_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description:
                "Suspend a sub-agent at the next turn boundary (steer or resume to continue)."
                    .into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "child_run_id": { "type": "string" }
                },
                "required": ["child_run_id"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: SuspendArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        match svc.suspend(args.child_run_id.trim()).await {
            Ok(()) => Ok(ok_output(format!(
                "suspended sub-agent {}",
                args.child_run_id.trim()
            ))),
            Err(AgentError::Tool(msg)) => Ok(err_output(msg)),
            Err(e) => Err(e),
        }
    }
}

pub struct ResumeSubagentTool;

#[derive(Deserialize)]
struct ResumeArgs {
    child_run_id: String,
}

#[async_trait]
impl Tool for ResumeSubagentTool {
    fn name(&self) -> &str {
        RESUME_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Resume a suspended sub-agent.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "child_run_id": { "type": "string" }
                },
                "required": ["child_run_id"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: ResumeArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        match svc.resume(args.child_run_id.trim()).await {
            Ok(()) => Ok(ok_output(format!(
                "resumed sub-agent {}",
                args.child_run_id.trim()
            ))),
            Err(AgentError::Tool(msg)) => Ok(err_output(msg)),
            Err(e) => Err(e),
        }
    }
}

pub struct SendSubagentTool;

#[derive(Deserialize)]
struct SendArgs {
    child_run_id: String,
    message: String,
}

#[async_trait]
impl Tool for SendSubagentTool {
    fn name(&self) -> &str {
        SEND_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Send a steer message to a running or suspended sub-agent (applied at its next turn). A completed, failed or cancelled sub-agent cannot be steered — spawn a new sub-agent for follow-up work instead of re-sending.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "child_run_id": { "type": "string" },
                    "message": { "type": "string", "description": "Instruction or correction for the sub-agent" }
                },
                "required": ["child_run_id", "message"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: SendArgs = parse_args(arguments_json)?;
        let Some(svc) = current_run().and_then(|c| c.subagent) else {
            return Ok(err_output("sub-agent control is not available in this run"));
        };
        match svc
            .send(args.child_run_id.trim(), args.message.trim())
            .await
        {
            Ok(()) => Ok(ok_output(format!(
                "steer queued for sub-agent {}",
                args.child_run_id.trim()
            ))),
            Err(AgentError::Tool(msg)) => Ok(err_output(msg)),
            Err(e) => Err(e),
        }
    }
}

fn parse_status_filter(s: &str) -> Option<SubagentJobStatus> {
    match s.trim().to_ascii_lowercase().as_str() {
        "running" => Some(SubagentJobStatus::Running),
        "suspended" => Some(SubagentJobStatus::Suspended),
        "completed" => Some(SubagentJobStatus::Completed),
        "failed" => Some(SubagentJobStatus::Failed),
        "cancelled" => Some(SubagentJobStatus::Cancelled),
        "all" | "" => None,
        _ => None,
    }
}
