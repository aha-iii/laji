//! Docker adapter：`docker exec` 进容器执行，文件系统与出网都由容器控制。
//!
//! 这是 Windows / macOS 上**唯一**现成可用的真实隔离路径：本地不需要实现内核级
//! 沙箱，复用容器即可。容器句柄由 [`laji_core::RuntimeBackend`] 准备，本 adapter
//! 只负责判断句柄是否可用。

use std::path::Path;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

use super::SandboxAdapter;

pub struct DockerAdapter;

impl SandboxAdapter for DockerAdapter {
    fn id(&self) -> &'static str {
        "docker_exec"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::DockerExec
    }

    /// 以「是否已分配容器句柄」为唯一判据，**不**探测 `docker` CLI 是否存在。
    ///
    /// CLI 存在但没有容器时若判为可用，`run_terminal` 会拿到 `None` 容器并退回在宿主上
    /// 执行——那就是「声明有隔离、实际无隔离」。句柄缺失必须走降级。
    fn available(&self, docker_container: Option<&str>) -> bool {
        docker_container.is_some_and(|c| !c.trim().is_empty())
    }

    fn capability(&self) -> SandboxCapability {
        SandboxCapability::of(IsolationKind::DockerExec)
    }

    fn decide(
        &self,
        _workspace: &Path,
        docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        SandboxDecision {
            docker_container: docker_container.map(str::to_string),
            extra_writable: extra_writable.to_vec(),
            capability: self.capability(),
            ..Default::default()
        }
    }
}
