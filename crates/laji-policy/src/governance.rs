//! [`GovernanceEngine`](laji_core::GovernanceEngine) 默认实现。
//!
//! 判定顺序（先命中先返回）：
//!
//! 1. **安全闸门**（`laji-security`）：硬拒 / 自我保护 / 受保护路径 → `Deny`；
//!    供应链 / 系统操作 / 外发 / 删除预算 → `RequireApproval`；
//! 2. capability preset 工具白/黑名单；
//! 3. [`BuiltinPolicyEngine`] 权限链。
//!
//! 安全闸门排在 preset 之前是刻意的：对「改 Agent 自身配置」这类**构造性绕过**，
//! 我们需要拿到安全域的归因（`security:self_protect`），而不是被 preset 先挡下、
//! 让用户以为只是「当前预设不允许这个工具」。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use laji_core::{
    AgentResult, GovernanceEngine, GovernanceOutcome, PermissionsSection, PolicyDecision,
    PolicyEngine, PolicyRequest, ResolvedPreset, SecuritySection,
};
use laji_security::ledger::{Ledger, MemoryLedger};
use laji_security::protection::ProtectionRegistry;
use laji_security::{Enforcement, SecurityEngine, SecurityPolicy, SecurityRequest};

use crate::BuiltinPolicyEngine;

/// 链式治理：安全闸门 → preset 白/黑名单 → permissions 策略。
pub struct ChainedGovernanceEngine {
    security: Option<Arc<SecurityEngine>>,
    policy: BuiltinPolicyEngine,
    /// 「临时放开」状态。由宿主持有并注入，热重载换芯时**复用同一个** `Arc`，
    /// 否则改一次配置就会把用户刚点开的临时放开悄悄关掉。
    relaxed: Arc<AtomicBool>,
}

impl ChainedGovernanceEngine {
    /// 不接安全闸门（等价于旧行为；供 eval / 嵌入式调用方使用）。
    pub fn new(policy: BuiltinPolicyEngine) -> Self {
        Self {
            security: None,
            policy,
            relaxed: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 接入安全闸门。
    pub fn with_security(policy: BuiltinPolicyEngine, security: Arc<SecurityEngine>) -> Self {
        Self {
            security: Some(security),
            policy,
            relaxed: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 接入宿主持有的「临时放开」标志。
    pub fn with_relax(mut self, relaxed: Arc<AtomicBool>) -> Self {
        self.relaxed = relaxed;
        self
    }

    /// 当前是否处于「临时放开」。
    pub fn is_relaxed(&self) -> bool {
        self.relaxed.load(Ordering::Relaxed)
    }

    pub fn from_permissions(section: &PermissionsSection) -> AgentResult<Self> {
        Ok(Self::new(BuiltinPolicyEngine::from_config(section)?))
    }

    /// 从 `[permissions]` + `[security]` 组装完整治理链。
    ///
    /// `ledger` 由调用方持有并在热重载间复用——否则每次改配置都会把 Run 级计数清零。
    pub fn from_config(
        permissions: &PermissionsSection,
        security: &SecuritySection,
        protection: Arc<ProtectionRegistry>,
        ledger: Arc<dyn Ledger>,
    ) -> AgentResult<Self> {
        let engine = build_security_engine(security, protection, ledger)?;
        Ok(Self::with_security(
            BuiltinPolicyEngine::from_config(permissions)?,
            Arc::new(engine),
        ))
    }

    /// 当前安全引擎（供 hook 路径共享同一份策略）。
    pub fn security(&self) -> Option<&Arc<SecurityEngine>> {
        self.security.as_ref()
    }

    /// 把 `PolicyRequest` 翻译成安全域的输入。
    fn security_request<'a>(req: &PolicyRequest<'a>) -> SecurityRequest<'a> {
        SecurityRequest {
            run_id: req.run_id,
            tool_name: req.tool_name,
            kind: req.kind,
            arguments_json: req.arguments_json,
            workspace_root: req.workspace_root,
            mode: req.mode,
            sandbox_policy: req.sandbox_policy,
            sandbox_fs_isolated: req.sandbox_fs_isolated,
        }
    }

    /// 当前安全策略；未接安全域时返回 `None`（等价于全部新开关关闭）。
    fn security_policy(&self) -> Option<&Arc<SecurityPolicy>> {
        self.security.as_ref().and_then(|s| s.policy())
    }

    /// 「自动批准文件修改」：工作区内的写入 / 改名 / 删除在**任何档位**下都免确认。
    ///
    /// 只对 `Write` 类生效，且要求本次调用的每一个目标路径都落在工作区内——绝对路径
    /// 必须真的以工作区为前缀，相对路径只要不靠 `..` 逃逸即可。任何一个目标越界就
    /// 不放行，交回审批通道。这样「自动批准」不会变成「绕过工作区边界」。
    fn auto_edit_allows(&self, req: &PolicyRequest<'_>) -> bool {
        let Some(policy) = self.security_policy() else {
            return false;
        };
        if !policy.auto_edit || req.kind != laji_core::ToolKind::Write {
            return false;
        }
        let targets = Self::security_request(req).target_paths();
        if targets.is_empty() {
            return false;
        }
        targets
            .iter()
            .all(|p| path_in_workspace(p, req.workspace_root))
    }
}

/// 目标路径是否落在工作区内。
///
/// 判据与安全域共用 [`laji_core::path_escapes_workspace`]：边界判定只允许有一份
/// 实现，否则「策略层放行、安全层认为越界」这种矛盾无法归因。
fn path_in_workspace(path: &str, workspace_root: &str) -> bool {
    !laji_core::path_escapes_workspace(path, workspace_root)
}

/// 外部（MCP）工具：`mcp:<server>:<tool>`。
fn is_mcp_tool(name: &str) -> bool {
    name.starts_with("mcp:")
}

/// 按 `[security]` 构建安全引擎；非法配置返回 `Err`。
pub fn build_security_engine(
    section: &SecuritySection,
    protection: Arc<ProtectionRegistry>,
    ledger: Arc<dyn Ledger>,
) -> AgentResult<SecurityEngine> {
    let policy = SecurityPolicy::from_section(section).map_err(laji_core::AgentError::Other)?;
    Ok(laji_security::engine::build_engine(
        policy, protection, ledger,
    ))
}

/// 便捷：不接审计的默认账本。
pub fn default_ledger() -> Arc<dyn Ledger> {
    Arc::new(MemoryLedger::new())
}

impl GovernanceEngine for ChainedGovernanceEngine {
    /// 「临时放开」：在有效期内把 `RequireApproval` 降为放行。
    ///
    /// `Deny` 不受影响——受保护路径与出厂硬拒是硬底线，放开模式也解不开；用户看到的
    /// 「放开」只是「不再逐次问你」，不是「关掉安全域」。
    fn evaluate_tool(
        &self,
        req: &PolicyRequest<'_>,
        preset: Option<&ResolvedPreset>,
    ) -> GovernanceOutcome {
        let out = self.decide(req, preset);
        if self.is_relaxed() && matches!(out.decision, PolicyDecision::RequireApproval(_)) {
            return GovernanceOutcome::allow();
        }
        out
    }
}

impl ChainedGovernanceEngine {
    /// 实际判定；[`Self::evaluate_tool`] 在它之上叠加「临时放开」。
    fn decide(
        &self,
        req: &PolicyRequest<'_>,
        preset: Option<&ResolvedPreset>,
    ) -> GovernanceOutcome {
        if let Some(security) = &self.security {
            let verdict = security.evaluate(&Self::security_request(req));
            if let Some(hit) = verdict.decisive() {
                match verdict.enforcement() {
                    Enforcement::Deny => {
                        return GovernanceOutcome::deny(
                            format!("security:{}", hit.gate),
                            hit.rule.clone(),
                            hit.detail.clone(),
                        );
                    }
                    Enforcement::Confirm => {
                        return GovernanceOutcome::require_approval(
                            format!("security:{}", hit.gate),
                            hit.rule.clone(),
                            hit.detail.clone(),
                            hit.risk.as_str(),
                        );
                    }
                    Enforcement::Allow => {}
                }
            }
        }

        // 联网工具总开关：与「这个动作危不危险」无关，是**可用性**开关，所以在闸门之后、
        // preset 与 allow 规则之前直接拒绝——`[permissions].allow` 不能把它打开。
        if let Some(policy) = self.security_policy() {
            if !policy.network_tools && crate::is_network_tool(req.tool_name) {
                return GovernanceOutcome::deny(
                    "security:network_tools",
                    "network_tools = false".to_string(),
                    format!("安全设置里关闭了联网搜索，{} 当前不可用", req.tool_name),
                );
            }
        }

        if let Some(p) = preset {
            if let Some(gate) = p.tool_allowed(req.tool_name) {
                return GovernanceOutcome::deny(
                    gate,
                    p.name.clone(),
                    format!(
                        "tool {} blocked by capability preset {}",
                        req.tool_name, p.name
                    ),
                );
            }
        }
        match self.policy.evaluate(req) {
            PolicyDecision::Allow => {
                // 「外部工具逐个授权」：放进 allow 规则之后判定，保留 `tool:mcp:*` 作为
                // 用户的显式逃生口——默认每个外部工具都要过审批。
                if self
                    .security_policy()
                    .is_some_and(|p| p.mcp_grant && is_mcp_tool(req.tool_name))
                    && !self.policy.explicitly_allows(req.tool_name)
                {
                    return GovernanceOutcome::require_approval(
                        "security:mcp_grant",
                        req.tool_name.to_string(),
                        format!("{} 是外部工具，按设置需要逐次授权", req.tool_name),
                        "",
                    );
                }
                GovernanceOutcome::allow()
            }
            PolicyDecision::Deny(reason) => {
                GovernanceOutcome::deny("policy:deny", String::new(), reason)
            }
            PolicyDecision::RequireApproval(reason) => {
                if self.auto_edit_allows(req) {
                    return GovernanceOutcome::allow();
                }
                GovernanceOutcome::require_approval("policy:approval", String::new(), reason, "")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{ApprovalMode, CapabilityPreset, PermissionsSection, SandboxPolicy, ToolKind};
    use laji_security::ledger::MemoryLedger;

    fn req<'a>(
        tool: &'a str,
        kind: ToolKind,
        mode: ApprovalMode,
        args: &'a str,
    ) -> PolicyRequest<'a> {
        PolicyRequest {
            tool_name: tool,
            kind,
            arguments_json: args,
            mode,
            sandbox_policy: SandboxPolicy::Unspecified,
            run_id: "run_test",
            workspace_root: "/w",
            sandbox_fs_isolated: false,
        }
    }

    fn engine() -> ChainedGovernanceEngine {
        let protection = Arc::new(ProtectionRegistry::new("/home/u", "/ad", &[]));
        let ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
        ChainedGovernanceEngine::from_config(
            &PermissionsSection::default(),
            &SecuritySection::default(),
            protection,
            ledger,
        )
        .unwrap()
    }

    #[test]
    fn preset_deny_before_policy() {
        let engine = ChainedGovernanceEngine::new(BuiltinPolicyEngine::default());
        let preset = ResolvedPreset::from_config(&CapabilityPreset {
            name: "ro".into(),
            tools_allow: vec!["builtin:read_*".into()],
            ..Default::default()
        });
        let out = engine.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Auto,
                "{}",
            ),
            Some(&preset),
        );
        assert!(matches!(out.decision, PolicyDecision::Deny(_)));
        assert_eq!(out.source, "preset:tools_allow");
    }

    #[test]
    fn security_runs_before_preset_and_wins() {
        let engine = engine();
        // preset 允许一切，但写 .laji/hooks.toml 仍必须被安全域拒绝。
        let preset = ResolvedPreset::from_config(&CapabilityPreset {
            name: "all".into(),
            tools_allow: vec!["builtin:*".into()],
            ..Default::default()
        });
        let args = r#"{"path":".laji/hooks.toml","content":"[hooks]"}"#;
        let out = engine.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Auto,
                args,
            ),
            Some(&preset),
        );
        assert!(
            matches!(out.decision, PolicyDecision::Deny(_)),
            "{:?}",
            out.decision
        );
        assert_eq!(out.source, "security:self_protect");
    }

    #[test]
    fn security_deny_survives_permissions_allow_star() {
        let protection = Arc::new(ProtectionRegistry::new("/home/u", "/ad", &[]));
        let ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
        let engine = ChainedGovernanceEngine::from_config(
            &PermissionsSection {
                mode: "auto".into(),
                allow: vec!["tool:*".into(), "shell:*".into()],
                ..Default::default()
            },
            &SecuritySection::default(),
            protection,
            ledger,
        )
        .unwrap();
        let args = r#"{"command":"rm -rf /"}"#;
        let out = engine.evaluate_tool(
            &req(
                "builtin:run_terminal",
                ToolKind::Execute,
                ApprovalMode::Auto,
                args,
            ),
            None,
        );
        assert!(matches!(out.decision, PolicyDecision::Deny(_)));
        assert_eq!(out.source, "security:hard_deny");
    }

    #[test]
    fn security_confirm_is_not_swallowed_by_auto_mode() {
        let engine = engine();
        let args = r#"{"command":"npm install"}"#;
        let out = engine.evaluate_tool(
            &req(
                "builtin:run_terminal",
                ToolKind::Execute,
                ApprovalMode::Auto,
                args,
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::RequireApproval(_)),
            "{:?}",
            out.decision
        );
        assert_eq!(out.source, "security:supply_chain");
    }

    #[test]
    fn plain_commands_fall_through_to_policy() {
        let engine = engine();
        let args = r#"{"command":"cargo test"}"#;
        let out = engine.evaluate_tool(
            &req(
                "builtin:run_terminal",
                ToolKind::Execute,
                ApprovalMode::Auto,
                args,
            ),
            None,
        );
        assert_eq!(out.decision, PolicyDecision::Allow);
        assert_eq!(out.source, "governance:allow");
    }

    fn engine_with(security: SecuritySection) -> ChainedGovernanceEngine {
        let protection = Arc::new(ProtectionRegistry::new("/home/u", "/ad", &[]));
        let ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
        ChainedGovernanceEngine::from_config(
            &PermissionsSection::default(),
            &security,
            protection,
            ledger,
        )
        .unwrap()
    }

    #[test]
    fn network_tools_off_denies_web_tools_and_allow_cannot_reopen() {
        let protection = Arc::new(ProtectionRegistry::new("/home/u", "/ad", &[]));
        let ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
        let engine = ChainedGovernanceEngine::from_config(
            &PermissionsSection {
                mode: "auto".into(),
                // 显式放行也压不住「联网工具已关闭」——那是可用性开关，不是审批档位。
                allow: vec!["tool:*".into()],
                ..Default::default()
            },
            &SecuritySection {
                network_tools: false,
                ..Default::default()
            },
            protection,
            ledger,
        )
        .unwrap();
        let out = engine.evaluate_tool(
            &req(
                "builtin:web_search",
                ToolKind::ReadOnly,
                ApprovalMode::Auto,
                r#"{"query":"x"}"#,
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::Deny(_)),
            "{:?}",
            out.decision
        );
        assert_eq!(out.source, "security:network_tools");

        // 非联网工具不受影响。
        let out = engine.evaluate_tool(
            &req(
                "builtin:read_file",
                ToolKind::ReadOnly,
                ApprovalMode::Auto,
                r#"{"path":"a"}"#,
            ),
            None,
        );
        assert_eq!(out.decision, PolicyDecision::Allow);
    }

    #[test]
    fn mcp_grant_needs_approval_unless_explicitly_allowed() {
        let engine = engine(); // 默认 mcp_grant = true
        let out = engine.evaluate_tool(
            &req(
                "mcp:github:create_issue",
                ToolKind::Execute,
                ApprovalMode::Auto,
                "{}",
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::RequireApproval(_)),
            "{:?}",
            out.decision
        );
        assert_eq!(out.source, "security:mcp_grant");

        // `tool:mcp:*` 是显式逃生口。
        let protection = Arc::new(ProtectionRegistry::new("/home/u", "/ad", &[]));
        let ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
        let permissive = ChainedGovernanceEngine::from_config(
            &PermissionsSection {
                mode: "auto".into(),
                allow: vec!["tool:mcp:*".into()],
                ..Default::default()
            },
            &SecuritySection::default(),
            protection,
            ledger,
        )
        .unwrap();
        let out = permissive.evaluate_tool(
            &req(
                "mcp:github:create_issue",
                ToolKind::Execute,
                ApprovalMode::Auto,
                "{}",
            ),
            None,
        );
        assert_eq!(out.decision, PolicyDecision::Allow);
    }

    #[test]
    fn auto_edit_allows_workspace_write_but_not_escape() {
        let engine = engine_with(SecuritySection {
            auto_edit: true,
            ..Default::default()
        });
        // 工作区内相对路径 → 不问。
        let out = engine.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Ask,
                r#"{"path":"src/a.ts"}"#,
            ),
            None,
        );
        assert_eq!(out.decision, PolicyDecision::Allow);

        // 工作区外绝对路径 → 照旧确认。
        let out = engine.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Ask,
                r#"{"path":"/tmp/outside.ts"}"#,
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::RequireApproval(_)),
            "{:?}",
            out.decision
        );

        // `..` 逃逸 → 照旧确认。
        let out = engine.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Ask,
                r#"{"path":"../outside.ts"}"#,
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::RequireApproval(_)),
            "{:?}",
            out.decision
        );

        // 默认关闭时行为不变。
        let off = engine_with(SecuritySection::default());
        let out = off.evaluate_tool(
            &req(
                "builtin:write_file",
                ToolKind::Write,
                ApprovalMode::Ask,
                r#"{"path":"src/a.ts"}"#,
            ),
            None,
        );
        assert!(
            matches!(out.decision, PolicyDecision::RequireApproval(_)),
            "{:?}",
            out.decision
        );
    }
}
