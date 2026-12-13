//! Windows Job Object adapter，附带可选的 Low Integrity 文件系统沙箱。
//!
//! 两种形态共用 `sandbox=windows_job` 这个配置值，但**能力声明必须跟着实际落地情况走**：
//!
//! - Job Object 只做进程树生命周期（超时级联终止子进程），不约束文件系统；
//! - 工作区树成功降为 Low 完整性后，shell 用 Low Integrity 令牌运行，越界写被
//!   强制完整性策略拒绝，此时才声明 [`IsolationKind::WindowsLowIntegrity`]。
//!
//! 标记失败（`icacls` 不可用 / 权限不足）就退回「无文件系统边界」，让策略层继续
//! fail-closed——绝不能让 `windows_job` 这个配置值暗示「已沙箱」。

use std::path::Path;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

use super::windows_confined;
use super::SandboxAdapter;

pub struct WindowsJobAdapter;

impl SandboxAdapter for WindowsJobAdapter {
    fn id(&self) -> &'static str {
        "windows_job"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::WindowsJob
    }

    fn available(&self, _docker_container: Option<&str>) -> bool {
        cfg!(windows)
    }

    /// Job Object 恒定可用；文件系统边界取决于 `icacls` 是否就位。
    fn capability(&self) -> SandboxCapability {
        if windows_confined::available() {
            SandboxCapability::of(IsolationKind::WindowsLowIntegrity)
        } else {
            SandboxCapability::of(IsolationKind::WindowsJob)
        }
    }

    /// 标记动作属于决策的一部分：`icacls` 递归改完整性级别是本次 Run 的前置条件，
    /// 结果直接决定本次声明哪一档能力。
    fn decide(
        &self,
        workspace: &Path,
        _docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        let confined = windows_confined::mark(workspace, extra_writable);
        SandboxDecision {
            windows_job: true,
            windows_confined: confined,
            extra_writable: extra_writable.to_vec(),
            capability: if confined {
                SandboxCapability::of(IsolationKind::WindowsLowIntegrity)
            } else {
                SandboxCapability::of(IsolationKind::WindowsJob)
            },
            ..Default::default()
        }
    }
}
