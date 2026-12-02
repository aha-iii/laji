//! 外部命令 Hook：manifest `contributions.hooks` 声明的进程，stdin 传 [`HookContext`] JSON。

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, HookContext, HookEvent, HookOutcome, RunHook};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;
use tracing::warn;

/// 单个插件贡献的命令 Hook。
pub struct CommandHook {
    plugin_id: String,
    events: Vec<HookEvent>,
    command: String,
    args: Vec<String>,
    cwd: PathBuf,
    timeout_ms: u64,
}

impl CommandHook {
    pub fn new(
        plugin_id: impl Into<String>,
        events: Vec<HookEvent>,
        command: impl Into<String>,
        args: Vec<String>,
        plugin_root: PathBuf,
        timeout_ms: u64,
    ) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            events,
            command: command.into(),
            args,
            cwd: plugin_root,
            timeout_ms,
        }
    }
}

#[async_trait]
impl RunHook for CommandHook {
    fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    fn events(&self) -> &[HookEvent] {
        &self.events
    }

    /// 自述将要以 `spawn` 执行的程序与参数，供 `HookRunner` 在启动进程前过安全闸门。
    fn command_line(&self) -> Option<(String, Vec<String>)> {
        Some((self.command.clone(), self.args.clone()))
    }

    async fn invoke(&self, ctx: &HookContext) -> AgentResult<HookOutcome> {
        let payload = serde_json::to_string(ctx)
            .map_err(|e| AgentError::Other(format!("hook context json: {e}")))?;
        let mut cmd = Command::new(&self.command);
        cmd.args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .current_dir(&self.cwd)
            .env("NERVE_HOOK_EVENT", ctx.event.as_str())
            .env("NERVE_HOOK_RUN_ID", &ctx.run_id)
            .env("LAJI_WORKSPACE", &ctx.workspace_root);
        let mut child = cmd
            .spawn()
            .map_err(|e| AgentError::Other(format!("hook {} spawn: {e}", self.plugin_id)))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(payload.as_bytes())
                .await
                .map_err(|e| AgentError::Other(format!("hook {} stdin: {e}", self.plugin_id)))?;
        }
        let dur = Duration::from_millis(self.timeout_ms.max(500));
        let out = timeout(dur, child.wait_with_output())
            .await
            .map_err(|_| {
                AgentError::Other(format!(
                    "hook {} timed out after {}ms",
                    self.plugin_id,
                    dur.as_millis()
                ))
            })?
            .map_err(|e| AgentError::Other(format!("hook {} wait: {e}", self.plugin_id)))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            warn!(
                plugin = %self.plugin_id,
                event = %ctx.event.as_str(),
                stderr = %stderr,
                "hook command exited non-zero; treating as Continue"
            );
            return Ok(HookOutcome::Continue);
        }
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if stdout.is_empty() {
            return Ok(HookOutcome::Continue);
        }
        serde_json::from_str(&stdout).map_err(|e| {
            AgentError::Other(format!(
                "hook {} invalid stdout json: {e}; stdout={stdout}",
                self.plugin_id
            ))
        })
    }
}
