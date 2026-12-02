use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

/// 插件贡献的外部命令工具：`plugin:<plugin_id>:<tool_id>`。
pub struct CommandTool {
    tool_name: String,
    description: String,
    parameters_schema: Value,
    kind: ToolKind,
    command: String,
    args: Vec<String>,
    cwd: Option<std::path::PathBuf>,
    timeout_ms: u64,
}

impl CommandTool {
    pub fn new(
        plugin_id: &str,
        tool_id: &str,
        description: String,
        parameters_schema: Value,
        kind: ToolKind,
        command: String,
        args: Vec<String>,
        plugin_root: std::path::PathBuf,
        timeout_ms: u64,
    ) -> Self {
        Self {
            tool_name: format!("plugin:{plugin_id}:{tool_id}"),
            description,
            parameters_schema,
            kind,
            command,
            args,
            cwd: Some(plugin_root),
            timeout_ms,
        }
    }
}

#[async_trait]
impl Tool for CommandTool {
    fn name(&self) -> &str {
        &self.tool_name
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.tool_name.clone(),
            description: self.description.clone(),
            parameters_schema: self.parameters_schema.clone(),
            kind: self.kind,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let mut cmd = Command::new(&self.command);
        cmd.args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .current_dir(self.cwd.as_deref().unwrap_or(workspace))
            .env("LAJI_WORKSPACE", workspace)
            .env("NERVE_TOOL_ARGS_JSON", arguments_json);
        let mut child = cmd
            .spawn()
            .map_err(|e| AgentError::Tool(format!("plugin tool spawn failed: {e}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(arguments_json.as_bytes())
                .await
                .map_err(|e| AgentError::Tool(format!("plugin tool stdin write failed: {e}")))?;
        }
        let dur = Duration::from_millis(self.timeout_ms.max(1_000));
        let out = timeout(dur, child.wait_with_output())
            .await
            .map_err(|_| {
                AgentError::Tool(format!("plugin tool timed out after {}ms", dur.as_millis()))
            })?
            .map_err(|e| AgentError::Tool(format!("plugin tool wait failed: {e}")))?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        let ok = out.status.success();
        let output = if stderr.trim().is_empty() {
            stdout
        } else if stdout.trim().is_empty() {
            stderr
        } else {
            format!("{stdout}\n--- stderr ---\n{stderr}")
        };
        Ok(ToolInvocationResult {
            ok,
            output_bytes: output.len() as u32,
            output,
        })
    }
}
