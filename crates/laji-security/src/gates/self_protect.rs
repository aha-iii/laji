//! 闸门：Agent 自身配置保护（自我提权）。
//!
//! 全链路最危险的一类：只要模型能改写 `.laji/hooks.toml`、`.laji/rules/` 或
//! `config.toml`，前面所有闸门都可以被下一次运行绕过。
//!
//! 因此本闸门**单独成层、跑在受保护路径之前**，且命中即 `Deny`——
//! 不提供确认通道。

use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::{touched_paths, Gate, Touch};
use crate::protection::ProtectionRegistry;
use std::sync::Arc;

const GATE: &str = "self_protect";

/// 只判定 `agent_self` 组。
const GROUPS: &[&str] = &["agent_self"];

pub struct SelfProtectGate {
    enabled: bool,
    protection: Arc<ProtectionRegistry>,
}

impl SelfProtectGate {
    pub fn new(enabled: bool, protection: Arc<ProtectionRegistry>) -> Self {
        Self {
            enabled,
            protection,
        }
    }
}

impl Gate for SelfProtectGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        10
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled {
            return None;
        }
        for (path, touch) in touched_paths(req) {
            if touch == Touch::Read {
                continue;
            }
            let Some(hit) = self
                .protection
                .check_in(&path, req.workspace_root, Some(GROUPS))
            else {
                continue;
            };
            return Some(Finding::deny(
                GATE,
                RiskLevel::Critical,
                hit.rule,
                String::from("改 Agent 自身的安全配置等于自我提权，会解除后续所有拦截"),
            ));
        }
        None
    }
}
