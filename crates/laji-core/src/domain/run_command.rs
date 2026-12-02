//! 进入 Run 的控制命令（Command Ingress）：与对外 `RunEvent`（Event Egress）严格分离。
//!
//! gRPC / CLI 将用户意图映射为本枚举，由 `RunControlPlane` 投递给 Loop；Loop 不得从 EventBus 反读命令。

use super::approval::ApprovalDecision;
use crate::ports::policy::{ApprovalMode, MemoryMode, SandboxPolicy};

/// 运行中**整体替换**的工具选择（技能 · MCP · 专家）。
///
/// 三者在 `CreateRun` 时是互相独立的字段，运行中改动只可能是用户拨了一次 chip，
/// 所以这里按「一份完整选择」投递：空数组 = 明确清空，不是「未设置」。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ToolPicksOverride {
    /// 非空 = 仅暴露所列 MCP server 的工具；空 = 全部已连接 MCP。
    pub mcp_servers: Vec<String>,
    /// `""` = 跟随 experts-registry；`none` = 禁用 persona；其他 = expert id / `a,b`。
    pub expert: String,
    /// composer 勾选的技能名（`skill:<name>` wire token 的名字部分）。
    pub skills: Vec<String>,
}

/// 外部写入 Run 的控制意图；须幂等或可安全重复（如 Cancel 已终态 Run）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunCommand {
    /// 协作式取消整个 Run；Loop 在下一检查点落 `Cancelled`。
    Cancel { run_id: String },
    /// 用户对 `(run_id, call_id)` 的审批决定。
    ApproveTool {
        run_id: String,
        call_id: String,
        decision: ApprovalDecision,
    },
    /// 运行中热切换本 Run 的策略；`None` = 该项保持不变。
    ///
    /// Loop 在下一个轮次边界应用（不中断已开始的工具批），同时同步提示词与工具表。
    /// 客户端只在 `livePolicySwitch` 开启时下发；关闭时策略仍随下一次 `CreateRun` 生效。
    SetPolicy {
        run_id: String,
        approval_mode: Option<ApprovalMode>,
        sandbox_policy: Option<SandboxPolicy>,
        /// 记忆档位；`None` = 不变。
        memory_mode: Option<MemoryMode>,
        /// 工具选择；`None` = 不变（`Some` 即使三个字段全空也表示「全部清空」）。
        tool_picks: Option<ToolPicksOverride>,
    },
}

impl RunCommand {
    pub fn run_id(&self) -> &str {
        match self {
            Self::Cancel { run_id } => run_id,
            Self::ApproveTool { run_id, .. } => run_id,
            Self::SetPolicy { run_id, .. } => run_id,
        }
    }
}
