//! **Port**：Shell 执行沙箱决策（Loop 固定；backend 可替换）。
//!
//! 这里必须把两件事分开：**决策**（本次 shell 跑在哪种隔离形态里）与**能力声明**
//! （该形态实际能保证什么）。混在一起，产品就无法回答「现在到底有没有文件系统边界」，
//! 只能一律按「有」假定——`windows_job` 一度被当成沙箱就是这个后果。
//!
//! 能力声明的用处是让**策略层按真实能力分档**：有内核隔离时不再重复盘问，
//! 无隔离时把 shell 边界判定收紧到 fail-closed（见 `laji-security` 的 shell 边界闸门）。

use std::path::Path;

/// 与 `[runtime.subagent].sandbox` 配置值对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxMode {
    None,
    LinuxBwrap,
    /// macOS `sandbox-exec`（Seatbelt profile）。
    MacosSeatbelt,
    /// Windows Job Object。**不约束文件系统**，只做进程树生命周期管理。
    WindowsJob,
    DockerExec,
}

impl SandboxMode {
    /// 解析配置值。未知值归 `None`：宁可声明无隔离，也不假装有。
    pub fn from_config(configured: &str) -> Self {
        match configured.trim().to_ascii_lowercase().as_str() {
            "linux_bwrap" | "bwrap" => Self::LinuxBwrap,
            "macos_seatbelt" | "seatbelt" | "sandbox-exec" => Self::MacosSeatbelt,
            "windows_job" => Self::WindowsJob,
            "docker_exec" => Self::DockerExec,
            _ => Self::None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::LinuxBwrap => "linux_bwrap",
            Self::MacosSeatbelt => "macos_seatbelt",
            Self::WindowsJob => "windows_job",
            Self::DockerExec => "docker_exec",
        }
    }
}

/// 本次 Run 实际生效的隔离形态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum IsolationKind {
    /// 仅策略 + 审批，无内核隔离。
    #[default]
    PolicyOnly,
    LinuxBwrap,
    MacosSeatbelt,
    /// Job Object：管进程树，不管路径。
    WindowsJob,
    DockerExec,
}

impl IsolationKind {
    /// 是否由内核 / 容器保证「工作区外不可写」。
    ///
    /// 返回 `false` 时策略层必须自行承担文件系统边界，且不能假定任何路径约束。
    pub fn enforces_fs_write_scope(self) -> bool {
        matches!(
            self,
            Self::LinuxBwrap | Self::MacosSeatbelt | Self::DockerExec
        )
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::PolicyOnly => "policy_only",
            Self::LinuxBwrap => "linux_bwrap",
            Self::MacosSeatbelt => "macos_seatbelt",
            Self::WindowsJob => "windows_job",
            Self::DockerExec => "docker_exec",
        }
    }
}

/// 执行层**声明**的能力；策略层据此决定「还要不要问」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SandboxCapability {
    pub isolation: IsolationKind,
    /// 工作区外写入是否会被执行层挡下。
    pub fs_write_scoped: bool,
    /// 出网是否受沙箱控制。
    pub network_scoped: bool,
}

impl SandboxCapability {
    /// 无内核隔离：唯一防线是策略 + 审批。
    pub fn policy_only() -> Self {
        Self {
            isolation: IsolationKind::PolicyOnly,
            fs_write_scoped: false,
            network_scoped: false,
        }
    }

    /// 由隔离形态推导能力。容器视为同时收拢了出网（其 egress 由容器网络控制）。
    pub fn of(isolation: IsolationKind) -> Self {
        Self {
            isolation,
            fs_write_scoped: isolation.enforces_fs_write_scope(),
            network_scoped: matches!(isolation, IsolationKind::DockerExec),
        }
    }
}

/// 单次 Run / shell 调用的沙箱决策（由 Port 解析）。
#[derive(Debug, Clone, Default)]
pub struct SandboxDecision {
    pub bwrap: bool,
    /// macOS Seatbelt：`sandbox-exec -p <profile>` 的 profile 文本。
    pub seatbelt_profile: Option<String>,
    pub windows_job: bool,
    pub docker_container: Option<String>,
    pub capability: SandboxCapability,
}

impl SandboxDecision {
    /// 实际生效的隔离形态（用于审计与提示文案）。
    pub fn isolation(&self) -> IsolationKind {
        self.capability.isolation
    }
}

/// 从配置 + 环境解析沙箱；默认实现在 `laji-tools::DefaultSandboxPort`。
pub trait SandboxPort: Send + Sync {
    fn decide(
        &self,
        configured: &str,
        workspace: &Path,
        docker_container: Option<&str>,
    ) -> SandboxDecision;
}
