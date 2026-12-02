//! 闸门：Run 级删除预算。
//!
//! 单次删一个文件是正常动作；一次 Run 里连删几十个通常是模型误判了任务范围。
//! 这条约束**跨调用**，因此状态放在 [`crate::ledger`] 而不是闸门里。
//!
//! 记账口径：从专用删除工具与 shell 的 `rm` / `Remove-Item` 目标计数，
//! 每次评估累加一次。**已知限制**：同一轮内若工具被重复评估会重复计数，
//! 因此阈值只用于「提醒确认」，不用于硬性熔断。

use crate::config::DeleteBudgetPolicy;
use crate::domain::{Enforcement, Finding, RiskLevel, SecurityRequest};
use crate::gates::{touched_paths, Gate, Touch};
use crate::ledger::{Counter, Ledger};
use std::sync::Arc;

const GATE: &str = "delete_budget";

pub struct DeleteBudgetGate {
    enabled: bool,
    policy: DeleteBudgetPolicy,
    ledger: Arc<dyn Ledger>,
}

impl DeleteBudgetGate {
    pub fn new(enabled: bool, policy: DeleteBudgetPolicy, ledger: Arc<dyn Ledger>) -> Self {
        Self {
            enabled,
            policy,
            ledger,
        }
    }
}

impl Gate for DeleteBudgetGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        60
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled || self.policy.max_files_per_run == 0 || req.run_id.is_empty() {
            return None;
        }
        let deleting = touched_paths(req)
            .into_iter()
            .filter(|(_, t)| *t == Touch::Delete)
            .count() as u64;
        if deleting == 0 {
            return None;
        }
        let total = self.ledger.add(req.run_id, Counter::DeletedFiles, deleting);
        let cap = self.policy.max_files_per_run as u64;
        if total <= cap {
            return None;
        }

        let detail = format!("本次运行已删除 {total} 个文件，超过上限 {cap}");
        let rule = format!("delete_budget:{cap}");
        Some(match self.policy.enforcement {
            Enforcement::Deny => Finding::deny(GATE, RiskLevel::High, rule, detail),
            // `Allow` 在这里无意义（闸门存在的理由就是拦），按最保守的 Confirm 处理。
            Enforcement::Confirm | Enforcement::Allow => {
                Finding::confirm(GATE, RiskLevel::Medium, rule, detail)
            }
        })
    }
}
