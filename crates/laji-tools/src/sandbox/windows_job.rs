//! Windows Job Object adapter。
//!
//! **明确声明：它不约束文件系统。** Job Object 只做进程树生命周期（超时级联终止
//! 子进程），路径边界仍然只能由策略 + 审批承担。
//!
//! 因此本 adapter 的 capability 恒为「无文件系统边界」，策略层据此保持 fail-closed。
//! 真正的 Windows 文件系统隔离需要 Restricted Token + ACL（受限令牌 + 只对工作区
//! 目录授写 ACE），尚未实现——在实现之前，名字与能力声明必须保持分离，不能让
//! `windows_job` 这个配置值暗示「已沙箱」。

use std::path::Path;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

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

    /// `IsolationKind::WindowsJob::enforces_fs_write_scope()` 为 `false`，
    /// 能力推导因此自动落在「无文件系统边界」——这正是我们要它表达的意思。
    fn capability(&self) -> SandboxCapability {
        SandboxCapability::of(IsolationKind::WindowsJob)
    }

    fn decide(&self, _workspace: &Path, _docker_container: Option<&str>) -> SandboxDecision {
        SandboxDecision {
            windows_job: true,
            capability: self.capability(),
            ..Default::default()
        }
    }
}
