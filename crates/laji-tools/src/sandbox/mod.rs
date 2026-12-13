//! 沙箱 adapter 插件化层。
//!
//! 分工刻意分开：adapter 只回答「本机能不能用、用起来能保证什么」；命令构造仍由
//! `run_terminal` 按 [`laji_core::SandboxDecision`] 完成——那里已有稳定的
//! Windows / Unix 分支，不为插件化再造一层间接。
//!
//! 新增一种隔离 = 新增一个实现 [`SandboxAdapter`] 的模块 + 在
//! [`SandboxRegistry::with_builtins`] 里加一行。
//!
//! 降级是**显式**的：目标 adapter 不可用时落到 [`none::NoneAdapter`]，并如实声明
//! [`laji_core::SandboxCapability::policy_only`]——绝不假装有隔离。

pub mod docker;
pub mod linux_bwrap;
pub mod macos_seatbelt;
pub mod none;
pub mod windows_confined;
pub mod windows_job;

use std::path::Path;
use std::sync::Arc;

use laji_core::{SandboxCapability, SandboxDecision, SandboxMode};

/// 一个可插拔的隔离执行方案。
pub trait SandboxAdapter: Send + Sync {
    /// 稳定 id（小写蛇形），用于审计与配置归因。
    fn id(&self) -> &'static str;

    fn mode(&self) -> SandboxMode;

    /// 本机 / 本次调用是否可用。`false` → registry 降级并声明无隔离。
    fn available(&self, docker_container: Option<&str>) -> bool;

    /// 该方案能保证什么。不可用时**不得**声称有文件系统边界。
    fn capability(&self) -> SandboxCapability;

    /// 本方案生效时的完整决策（含能力声明）。
    ///
    /// `extra_writable` 是用户声明的额外可写目录（`[runtime].sandbox_extra_writable`）；
    /// 不支持逐目录放行的方案可以忽略，但必须把原值回传，便于上游统一记账。
    fn decide(
        &self,
        workspace: &Path,
        docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision;
}

/// 有序 adapter 集合。
pub struct SandboxRegistry {
    adapters: Vec<Arc<dyn SandboxAdapter>>,
}

impl Default for SandboxRegistry {
    fn default() -> Self {
        Self::with_builtins()
    }
}

impl SandboxRegistry {
    /// 内置适配器。`mode` 唯一，顺序只影响可读性。
    pub fn with_builtins() -> Self {
        Self {
            adapters: vec![
                Arc::new(linux_bwrap::LinuxBwrapAdapter),
                Arc::new(macos_seatbelt::MacosSeatbeltAdapter),
                Arc::new(docker::DockerAdapter),
                Arc::new(windows_job::WindowsJobAdapter),
                Arc::new(none::NoneAdapter),
            ],
        }
    }

    pub fn ids(&self) -> Vec<&'static str> {
        self.adapters.iter().map(|a| a.id()).collect()
    }

    /// 解析配置为决策；目标 adapter 不可用时降级为无隔离并如实声明能力。
    ///
    /// 降级是安全相关的可见事件：调用方见
    /// `capability.fs_write_scoped == false` 就应把策略层收紧到 fail-closed
    /// （见 `laji-security` 的 shell 边界闸门）。
    pub fn decide(
        &self,
        configured: &str,
        workspace: &Path,
        docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        let mode = SandboxMode::from_config(configured);
        let adapter = self
            .adapters
            .iter()
            .find(|a| a.mode() == mode && a.available(docker_container));
        let Some(adapter) = adapter else {
            return SandboxDecision {
                capability: SandboxCapability::policy_only(),
                ..Default::default()
            };
        };
        adapter.decide(workspace, docker_container, extra_writable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::IsolationKind;
    use std::path::Path;

    /// 配置了本机用不上的档位 → 降级为 policy_only，且**必须**如实声明无文件系统边界。
    #[test]
    fn unavailable_mode_degrades_to_policy_only() {
        let registry = SandboxRegistry::with_builtins();
        let ws = Path::new("/tmp/ws");

        // 未知配置值：没有适配器能认领 → 降级，不假装有隔离。
        let d = registry.decide("not_a_mode", ws, None, &[]);
        assert_eq!(d.isolation(), IsolationKind::PolicyOnly);
        assert!(!d.capability.fs_write_scoped);

        // `docker_exec` 但没有容器句柄：同样降级，不能退回宿主却又声明有边界。
        let d = registry.decide("docker_exec", ws, None, &[]);
        assert_eq!(d.isolation(), IsolationKind::PolicyOnly);
        assert!(!d.capability.fs_write_scoped);
        assert!(d.docker_container.is_none());
    }

    /// 场景：未装 bwrap 的主机（如 mac）上配 `linux_bwrap` → 无声降级，无文件系统边界。
    #[test]
    fn linux_bwrap_without_binary_degrades_to_policy_only() {
        if linux_bwrap::LinuxBwrapAdapter.available(None) {
            eprintln!("skip: bwrap installed on this host");
            return;
        }
        let d = SandboxRegistry::with_builtins().decide(
            "linux_bwrap",
            Path::new("/tmp/ws"),
            None,
            &[],
        );
        assert_eq!(d.isolation(), IsolationKind::PolicyOnly);
        assert!(!d.capability.fs_write_scoped, "降级后不得声明有边界");
        assert!(!d.bwrap);
    }
}
