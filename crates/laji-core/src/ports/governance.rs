//! **Port**：工具调用前的治理链（preset 门禁 + 权限策略）。

use crate::ports::policy::{PolicyDecision, PolicyRequest};

/// 治理结论：策略决策 + 命中来源（审计 / 事件 / 回灌模型原因）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GovernanceOutcome {
    pub decision: PolicyDecision,
    /// 稳定机器可读来源，例如 `preset:tools_allow`、`policy:hard_deny`。
    pub source: String,
    /// 人类可读规则标识；空 = 无具体规则名。
    pub rule: String,
    /// 命中风险（`low` / `medium` / `high` / `critical`）；空 = 未知。
    ///
    /// 只有安全闸门的确认类命中才有值（[`laji_security::domain::RiskLevel`]），
    /// 策略层的通用审批（网络门控 / 默认档位）无风险概念，保持空串。
    pub risk: String,
}

impl GovernanceOutcome {
    pub fn allow() -> Self {
        Self {
            decision: PolicyDecision::Allow,
            source: "governance:allow".into(),
            rule: String::new(),
            risk: String::new(),
        }
    }

    pub fn deny(
        source: impl Into<String>,
        rule: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            decision: PolicyDecision::Deny(reason.into()),
            source: source.into(),
            rule: rule.into(),
            risk: String::new(),
        }
    }

    /// `risk` 取 `low` / `medium` / `high` / `critical`；空串 = 无风险信息。
    pub fn require_approval(
        source: impl Into<String>,
        rule: impl Into<String>,
        reason: impl Into<String>,
        risk: impl Into<String>,
    ) -> Self {
        Self {
            decision: PolicyDecision::RequireApproval(reason.into()),
            source: source.into(),
            rule: rule.into(),
            risk: risk.into(),
        }
    }
}

/// **Port**：Run 内工具调用前的治理链；实现位于 `laji-policy`。
pub trait GovernanceEngine: Send + Sync {
    fn evaluate_tool(
        &self,
        req: &PolicyRequest<'_>,
        preset: Option<&crate::governance::ResolvedPreset>,
    ) -> GovernanceOutcome;
}

/// 可热替换的 [`GovernanceEngine`] 包装：启动时装入初始实现，配置重载时整体换芯，
/// 让 `[permissions]` 的修改不重启 daemon 即可生效。
pub struct SwappableGovernance {
    inner: std::sync::RwLock<std::sync::Arc<dyn GovernanceEngine>>,
}

impl SwappableGovernance {
    pub fn new(initial: std::sync::Arc<dyn GovernanceEngine>) -> Self {
        Self {
            inner: std::sync::RwLock::new(initial),
        }
    }

    /// 原子替换内部实现；此后所有评估走新策略。
    pub fn swap(&self, next: std::sync::Arc<dyn GovernanceEngine>) {
        // 锁中毒只可能来自评估路径 panic；into_inner 保证换芯仍可用。
        *self.inner.write().unwrap_or_else(|p| p.into_inner()) = next;
    }
}

impl GovernanceEngine for SwappableGovernance {
    fn evaluate_tool(
        &self,
        req: &PolicyRequest<'_>,
        preset: Option<&crate::governance::ResolvedPreset>,
    ) -> GovernanceOutcome {
        let guard = self.inner.read().unwrap_or_else(|p| p.into_inner());
        guard.evaluate_tool(req, preset)
    }
}
