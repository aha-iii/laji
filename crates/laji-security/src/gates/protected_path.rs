//! 闸门：受保护路径。
//!
//! 四组内置清单见 [`crate::protection::builtin_groups`]。默认只保护**写与删**：
//! 读取受保护目录（例如读 `~/.ssh/id_rsa` 做排查）是常见动作，一刀切会天天误伤。
//! 需要时用 `[security].protect_reads = true` 打开。
//!
//! 判定**高于** `[permissions].allow`——权限链里的 `tool:*` 规则不能把它顶掉。

use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::{touched_paths, Gate, Touch};
use crate::protection::ProtectionRegistry;
use std::sync::Arc;

const GATE: &str = "protected_path";

/// `agent_self` 已由 [`super::self_protect::SelfProtectGate`] 以更高优先级覆盖，
/// 这里跳过以免重复归因。
const SKIP_GROUPS: &[&str] = &["agent_self"];

pub struct ProtectedPathGate {
    enabled: bool,
    protect_reads: bool,
    protection: Arc<ProtectionRegistry>,
}

impl ProtectedPathGate {
    pub fn new(enabled: bool, protect_reads: bool, protection: Arc<ProtectionRegistry>) -> Self {
        Self {
            enabled,
            protect_reads,
            protection,
        }
    }
}

impl Gate for ProtectedPathGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        20
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled {
            return None;
        }
        for (path, touch) in touched_paths(req) {
            if touch == Touch::Read && !self.protect_reads {
                continue;
            }
            let Some(hit) =
                self.protection
                    .check_in(&path, req.workspace_root, Some(&all_but(SKIP_GROUPS)))
            else {
                continue;
            };
            let action = match touch {
                Touch::Write => "写入",
                Touch::Delete => "删除",
                Touch::Read => "读取",
            };
            return Some(Finding::deny(
                GATE,
                RiskLevel::High,
                hit.rule.clone(),
                format!("{action}受保护路径 {path}（命中「{}」）", hit.rule),
            ));
        }
        None
    }
}

/// `check_in` 接受白名单，这里取「除跳过组外的全部」——显式列出以便新增组时不会漏网。
fn all_but(skip: &[&str]) -> Vec<&'static str> {
    ["system", "credentials", "autostart", "user_added"]
        .into_iter()
        .filter(|g| !skip.contains(g))
        .collect()
}
