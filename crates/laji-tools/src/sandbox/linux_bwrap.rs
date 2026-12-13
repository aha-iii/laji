//! Linux bubblewrap adapter：内核级文件系统边界（根只读，仅工作区可写）。
//!
//! 这是唯一「文件系统边界由内核保证」的本地方案，因此策略层可以据此少问一次；
//! 命令构造仍在 `run_terminal::bwrap_shell_command`。

use std::path::Path;
use std::sync::OnceLock;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

use super::SandboxAdapter;

pub struct LinuxBwrapAdapter;

/// `bwrap` 是否存在。进程级缓存：`decide` 在每次 shell 调用前都会跑，
/// 不缓存就变成每条命令 fork 一个 shell 只为问一句「装了吗」。
fn bwrap_present() -> bool {
    static PRESENT: OnceLock<bool> = OnceLock::new();
    *PRESENT.get_or_init(bwrap_available)
}

#[cfg(not(windows))]
fn bwrap_available() -> bool {
    crate::run_terminal::bwrap_available()
}

#[cfg(windows)]
fn bwrap_available() -> bool {
    false
}

impl SandboxAdapter for LinuxBwrapAdapter {
    fn id(&self) -> &'static str {
        "linux_bwrap"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::LinuxBwrap
    }

    /// 缺 `bwrap` 即不可用 → 由 registry 降级并声明无隔离（而不是静默按无沙箱执行，
    /// 那样调用方会以为边界还在）。
    fn available(&self, _docker_container: Option<&str>) -> bool {
        bwrap_present()
    }

    fn capability(&self) -> SandboxCapability {
        SandboxCapability::of(IsolationKind::LinuxBwrap)
    }

    fn decide(
        &self,
        _workspace: &Path,
        _docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        SandboxDecision {
            bwrap: true,
            extra_writable: extra_writable.to_vec(),
            capability: self.capability(),
            ..Default::default()
        }
    }
}
