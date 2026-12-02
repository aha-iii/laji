//! 运行中策略热切换登记表（Command Ingress 的 SetPolicy 落地）。
//!
//! 客户端经 `SetRunPolicy` 投递一份覆盖，Loop 在**下一个轮次边界** `take` 一次并应用：
//! 已开始的工具批不中断（与 Claude Code 的 per-turn 语义一致），后续工具调用、提示词与
//! 工具表立刻按新策略走。`None` 字段表示该项不变。
//!
//! 登记表只负责「待应用」这一件事：谁调用了它（UI / CLI）、是否调用（`livePolicySwitch`）
//! 都在客户端决定，daemon 不做二次门控 —— 同一 Run 的策略真相源仍只有一处（引擎局部变量）。

use std::collections::HashMap;
use std::sync::Arc;

use laji_core::{ApprovalMode, MemoryMode, SandboxPolicy, ToolPicksOverride};
use tokio::sync::RwLock;

/// 一次待应用的策略覆盖；`None` = 该项保持不变。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PolicyOverride {
    pub approval_mode: Option<ApprovalMode>,
    pub sandbox_policy: Option<SandboxPolicy>,
    pub memory_mode: Option<MemoryMode>,
    /// 技能 / MCP / 专家整体替换（`Some` 即代表全部生效，含「全清空」）。
    pub tool_picks: Option<ToolPicksOverride>,
}

impl PolicyOverride {
    pub fn is_empty(&self) -> bool {
        self.approval_mode.is_none()
            && self.sandbox_policy.is_none()
            && self.memory_mode.is_none()
            && self.tool_picks.is_none()
    }
}

#[derive(Clone, Default)]
pub struct PolicyRegistry {
    pending: Arc<RwLock<HashMap<String, PolicyOverride>>>,
}

impl PolicyRegistry {
    /// 合并写入：用户连续改两个下拉时，两次投递各自只带一个字段，不能互相覆盖。
    pub async fn set(&self, run_id: &str, over: PolicyOverride) {
        if over.is_empty() {
            return;
        }
        let mut pending = self.pending.write().await;
        let entry = pending.entry(run_id.to_string()).or_default();
        if over.approval_mode.is_some() {
            entry.approval_mode = over.approval_mode;
        }
        if over.sandbox_policy.is_some() {
            entry.sandbox_policy = over.sandbox_policy;
        }
        if over.memory_mode.is_some() {
            entry.memory_mode = over.memory_mode;
        }
        if over.tool_picks.is_some() {
            entry.tool_picks = over.tool_picks;
        }
    }

    /// 取出并清空：引擎每个轮次边界调用一次，因此同一份覆盖只会被应用一次。
    pub async fn take(&self, run_id: &str) -> Option<PolicyOverride> {
        self.pending.write().await.remove(run_id)
    }

    pub async fn forget_run(&self, run_id: &str) {
        self.pending.write().await.remove(run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(m: ApprovalMode) -> PolicyOverride {
        PolicyOverride {
            approval_mode: Some(m),
            ..PolicyOverride::default()
        }
    }

    fn sandbox(s: SandboxPolicy) -> PolicyOverride {
        PolicyOverride {
            approval_mode: None,
            sandbox_policy: Some(s),
            ..PolicyOverride::default()
        }
    }

    #[tokio::test]
    async fn empty_override_is_ignored() {
        let reg = PolicyRegistry::default();
        reg.set("r", PolicyOverride::default()).await;
        assert!(reg.take("r").await.is_none());
    }

    #[tokio::test]
    async fn consecutive_switches_merge_instead_of_overwriting() {
        let reg = PolicyRegistry::default();
        reg.set("r", mode(ApprovalMode::Auto)).await;
        reg.set("r", sandbox(SandboxPolicy::Unrestricted)).await;
        let got = reg.take("r").await.expect("merged override");
        assert_eq!(got.approval_mode, Some(ApprovalMode::Auto));
        assert_eq!(got.sandbox_policy, Some(SandboxPolicy::Unrestricted));
    }

    #[tokio::test]
    async fn take_consumes_so_a_turn_applies_it_once() {
        let reg = PolicyRegistry::default();
        reg.set("r", mode(ApprovalMode::ReadOnly)).await;
        assert!(reg.take("r").await.is_some());
        assert!(reg.take("r").await.is_none());
    }

    #[tokio::test]
    async fn runs_are_isolated_and_forgettable() {
        let reg = PolicyRegistry::default();
        reg.set("a", mode(ApprovalMode::Debug)).await;
        reg.set("b", mode(ApprovalMode::Plan)).await;
        reg.forget_run("a").await;
        assert!(reg.take("a").await.is_none());
        assert_eq!(
            reg.take("b").await.map(|o| o.approval_mode),
            Some(Some(ApprovalMode::Plan))
        );
    }
}
