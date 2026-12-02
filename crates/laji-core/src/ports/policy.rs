use serde::{Deserialize, Serialize};

use crate::ports::tool::ToolKind;

/// 一次 Run 的放行策略；数值与 protobuf `ApprovalMode` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum ApprovalMode {
    /// 只读放行；写 / 执行需审批（除 allow 列表命中）。
    #[default]
    Ask = 1,
    /// 除硬 deny 外全部放行。
    Auto = 2,
    /// 只允许只读工具。
    ReadOnly = 3,
    /// Plan 模式：工具集同 `ReadOnly`；模型先产出计划，Loop 发 `PlanProposed` 等用户批准后
    /// 以 daemon 默认模式创建续接 Run 执行（状态机见 `docs/ARCHITECTURE.md §4.3.3`）。
    Plan = 4,
    /// Debug 模式：完整工具集；只读与 `run_terminal` 自动放行，写文件需审批（见 policy 引擎）。
    Debug = 5,
}

/// Run 级沙箱范围；与 [`ApprovalMode`] 正交。数值与 protobuf `SandboxPolicy` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum SandboxPolicy {
    /// 未指定；运行时按 [`Self::effective`] 视为 `WorkspaceScoped`。
    #[default]
    Unspecified = 0,
    /// 工作区文件边界 + 联网需确认（见 `laji-policy`）。
    WorkspaceScoped = 1,
    /// 文件系统只读沙箱：非只读工具拒绝（与 ReadOnly 审批预设一致）。
    ReadOnly = 2,
    /// 不施加沙箱级联网门控。
    Unrestricted = 3,
}

impl SandboxPolicy {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Unspecified),
            1 => Some(Self::WorkspaceScoped),
            2 => Some(Self::ReadOnly),
            3 => Some(Self::Unrestricted),
            _ => None,
        }
    }

    pub fn effective(self) -> Self {
        match self {
            Self::Unspecified => Self::WorkspaceScoped,
            other => other,
        }
    }

    /// 是否对联网类 builtin 施加「需确认」门控（与 approval auto 无关）。
    pub fn gates_network_tools(self) -> bool {
        matches!(self.effective(), Self::WorkspaceScoped | Self::ReadOnly)
    }
}

impl ApprovalMode {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Ask),
            2 => Some(Self::Auto),
            3 => Some(Self::ReadOnly),
            4 => Some(Self::Plan),
            5 => Some(Self::Debug),
            _ => None,
        }
    }

    /// 只暴露只读工具集的模式（`ReadOnly` 与 `Plan`）；策略层对非只读工具一律拒绝。
    pub fn is_read_only_toolset(self) -> bool {
        matches!(self, Self::ReadOnly | Self::Plan)
    }

    pub fn is_debug(self) -> bool {
        matches!(self, Self::Debug)
    }
}

/// Run 级记忆档位（Composer「记忆」chip）；数值与 protobuf `MemoryPolicy` 对齐。
///
/// 与沙箱 / 审批模式正交，只决定记忆的**读**（是否注入提示词）与**写**（remember /
/// 会话摘要是否落库）两个方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum MemoryMode {
    /// 跟随 `config.toml [memory]`（现状行为）。
    #[default]
    Inherit = 1,
    /// 不注入旧记忆；remember 与会话摘要照常写。
    WriteOnly = 2,
    /// 不读不写。
    Off = 3,
}

impl MemoryMode {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 | 1 => Some(Self::Inherit),
            2 => Some(Self::WriteOnly),
            3 => Some(Self::Off),
            _ => None,
        }
    }

    /// 是否把已有记忆注入提示词。
    pub fn injects(self) -> bool {
        matches!(self, Self::Inherit)
    }

    /// 是否允许写入（remember / forget / correct 与会话摘要）。
    pub fn allows_writes(self) -> bool {
        !matches!(self, Self::Off)
    }
}

/// 策略引擎的输入：Loop 在每次工具调用前构造。
#[derive(Debug, Clone, Copy)]
pub struct PolicyRequest<'a> {
    pub tool_name: &'a str,
    pub kind: ToolKind,
    /// 原始 JSON 参数；shell 类工具由引擎自行提取 `command`。
    pub arguments_json: &'a str,
    pub mode: ApprovalMode,
    /// CreateRun 锁定；缺省为 [`SandboxPolicy::Unspecified`] → 工作区沙箱。
    pub sandbox_policy: SandboxPolicy,
    /// 本次 Run 的 id；安全域的 Run 级预算（如删除计数）依赖它。空串 = 不记账。
    pub run_id: &'a str,
    /// 工作区根的绝对路径；安全域据此解析相对路径。空串 = 未知（相对路径不参与判定）。
    pub workspace_root: &'a str,
    /// 本次 Run 的执行层是否已由内核 / 容器保证工作区写边界
    /// （`RunContext::sandbox_capability.fs_write_scoped`）。`false` → shell 边界闸门
    /// 走 fail-closed：没有内核兜底时，不能把「判不出」当成「没越界」。
    pub sandbox_fs_isolated: bool,
}

impl<'a> PolicyRequest<'a> {
    /// 补全安全域所需的上下文，保持既有构造点简洁。
    pub fn with_run(self, run_id: &'a str, workspace_root: &'a str) -> Self {
        Self {
            run_id,
            workspace_root,
            ..self
        }
    }
}

/// 工具执行前的策略结论。`Deny` / `RequireApproval` 携带给用户看的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow,
    Deny(String),
    RequireApproval(String),
}

/// **Port**：执行前策略。实现位于 `laji-policy`；MCP 工具复用同一入口。
pub trait PolicyEngine: Send + Sync {
    fn evaluate(&self, req: &PolicyRequest<'_>) -> PolicyDecision;
}
