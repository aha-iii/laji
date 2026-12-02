//! 命令型 Hook 的**执行闸门**。
//!
//! `.laji/hooks.toml` 是 workspace 级文件、`write_file` 直接可写，由 `HookRunner`
//! 加载后用 `tokio::process::Command::spawn` 起进程。这条路径**完全绕开**
//! `PolicyEngine`——写一个 hooks.toml 等于任意命令执行。本模块把它接回安全域。

use std::sync::Arc;

use laji_core::{ApprovalMode, SandboxPolicy, ToolKind};
use laji_security::{Enforcement, SecurityEngine, SecurityRequest};

/// Hook 执行前的守门人。
pub trait HookGuard: Send + Sync {
    /// 允许执行返回 `Ok(())`；拒绝返回 `Err(给用户看的原因)`。
    fn allow_command(
        &self,
        run_id: &str,
        workspace_root: &str,
        source: &str,
        command_line: &str,
    ) -> Result<(), String>;
}

/// 接入 [`SecurityEngine`] 的实现。
///
/// **Hook 路径没有审批卡片通道**，因此 `Confirm` 在这里按 `Deny` 处理——
/// 对一个「一次授权换永久执行」的入口，fail-closed 是唯一安全的取舍。
/// 需要的用户可以通过 `[security]` 关掉对应闸门，而不是靠点「继续」。
pub struct SecurityHookGuard {
    engine: Arc<crate::security::SecuritySlot>,
}

impl SecurityHookGuard {
    pub fn new(engine: Arc<crate::security::SecuritySlot>) -> Self {
        Self { engine }
    }
}

impl HookGuard for SecurityHookGuard {
    fn allow_command(
        &self,
        run_id: &str,
        workspace_root: &str,
        source: &str,
        command_line: &str,
    ) -> Result<(), String> {
        let engine = self.engine.get();
        let args = serde_json::json!({ "command": command_line }).to_string();
        let req = SecurityRequest {
            run_id,
            tool_name: "hook:command",
            kind: ToolKind::Execute,
            arguments_json: &args,
            workspace_root,
            mode: ApprovalMode::Auto,
            sandbox_policy: SandboxPolicy::Unrestricted,
            // hook 路径无法逐次确认；本闸门在 `Unrestricted` 下本就 early-return，
            // 这里如实填「无隔离」即可。
            sandbox_fs_isolated: false,
        };
        let verdict = engine.evaluate(&req);
        match verdict.enforcement() {
            Enforcement::Allow => Ok(()),
            Enforcement::Confirm | Enforcement::Deny => {
                let hit = verdict.decisive();
                let gate = hit.map(|f| f.gate).unwrap_or("security");
                let detail = hit.map(|f| f.detail.clone()).unwrap_or_default();
                Err(format!(
                    "hook {source} 的命令被安全闸门 {gate} 拦下：{detail}（hook 路径无法逐次确认，如需放行请在 [security] 中调整）"
                ))
            }
        }
    }
}

/// 永远放行；仅供测试与安全域整体关闭时使用。
#[derive(Debug, Default)]
pub struct AllowAllHookGuard;

impl HookGuard for AllowAllHookGuard {
    fn allow_command(&self, _: &str, _: &str, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
}
