//! 进程内共享状态：Store + RunExecutor + 启动时配置快照 + 退出信号。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use laji_core::{ApprovalMode, ModelSection, ToolSurface};
use laji_mcp::ServerStatus;
use laji_runtime::{AuditLog, RunExecutor, SecuritySlot};
use laji_security::ledger::Ledger;
use tokio::sync::{Notify, RwLock};

pub struct DaemonState {
    pub started: Instant,
    /// 端点显示串；bind 后可更新（Ping）。
    pub socket_path: Mutex<PathBuf>,
    pub store: Arc<dyn laji_core::SessionStore>,
    pub executor: RunExecutor,
    pub mcp_status: Vec<ServerStatus>,
    pub local_model_base: Arc<RwLock<ModelSection>>,
    pub default_approval_mode: ApprovalMode,
    pub default_tool_surface: ToolSurface,
    pub shutdown: Arc<Notify>,
    /// 审计日志（启用时）；供配置热重载重建安全引擎时继续挂接 `AuditLogSecuritySink`。
    pub audit: Option<AuditLog>,
    /// 安全引擎槽：`[security]` 热重载时整体换芯；hook 路径长期持有同一槽位。
    pub security: Arc<SecuritySlot>,
    /// 「临时放开」：置真后治理链把「需要确认」降为放行，`Deny` 不动。
    /// 由 `SetSecurityRelax` 切换，到期由 `Relax::run` 的后台任务收回。
    pub security_relax: Arc<crate::security_relax::Relax>,
    /// Run 级安全记账；**必须跨重载复用**，否则改一次配置就把删除计数清零。
    pub security_ledger: Arc<dyn Ledger>,
    /// workspace 级连接器（`<workspace>/.laji/pet-mcp.json`）：与 `config.toml` 的全局
    /// 清单互不合并，工具只并进该 workspace 的宠物 Run。
    pub workspace_mcp: Arc<crate::workspace_mcp::WorkspaceMcp>,
}

impl DaemonState {
    pub fn endpoint_display(&self) -> String {
        self.socket_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .display()
            .to_string()
    }

    pub fn set_endpoint_display(&self, display: impl Into<String>) {
        *self.socket_path.lock().unwrap_or_else(|e| e.into_inner()) = PathBuf::from(display.into());
    }
}
