//! `builtin:async_subagent`：Deprecated alias for `subagent` with `mode=async`.

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    AgentResult, SubagentExecutionMode, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};

use crate::subagent::{invoke_subagent_spawn, SubagentTool, SUBAGENT_TOOL};
use crate::subagent_common::parameters_schema;

pub const ASYNC_SUBAGENT_TOOL: &str = "builtin:async_subagent";

pub struct AsyncSubagentTool;

#[async_trait]
impl Tool for AsyncSubagentTool {
    fn name(&self) -> &str {
        ASYNC_SUBAGENT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Deprecated alias for {SUBAGENT_TOOL} with mode=async. Prefer {SUBAGENT_TOOL} and set mode to async. Use builtin:wait_subagent / list_subagents to manage detached runs."
            ),
            parameters_schema: parameters_schema(),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        invoke_subagent_spawn(arguments_json, Some(SubagentExecutionMode::Async)).await
    }
}
