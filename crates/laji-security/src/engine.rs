//! 评估器：把闸门串成链，产出**唯一**结论。
//!
//! 引擎只做三件事：按优先级跑闸门、遇到 `Deny` 立即短路、把命中交给审计。
//! 「谁调用、命中之后做什么」由上层（治理链 / hook 执行器）决定。

use std::sync::Arc;

use crate::audit::SecurityAuditSink;
use crate::config::SecurityPolicy;
use crate::domain::{Enforcement, SecurityRequest, SecurityVerdict};
use crate::gates::delete_budget::DeleteBudgetGate;
use crate::gates::egress::EgressGate;
use crate::gates::hard_deny::HardDenyGate;
use crate::gates::protected_path::ProtectedPathGate;
use crate::gates::self_protect::SelfProtectGate;
use crate::gates::shell_scope::ShellScopeGate;
use crate::gates::supply_chain::SupplyChainGate;
use crate::gates::system_ops::SystemOpsGate;
use crate::gates::{Gate, GateDeps};
use crate::ledger::Ledger;

pub struct SecurityEngine {
    /// 已按优先级升序排列。
    gates: Vec<Box<dyn Gate>>,
    ledger: Arc<dyn Ledger>,
    audit: Option<Arc<dyn SecurityAuditSink>>,
    /// 装配时使用的受保护路径表；供设置页展示当前生效清单。
    protection: Option<Arc<crate::protection::ProtectionRegistry>>,
    /// 装配时使用的策略；治理链要读 `network_tools` / `mcp_grant` / `file_scope` 这类
    /// **工具分类相关**的开关——它们不属于任何单个闸门，但必须与闸门同源同代。
    policy: Option<Arc<SecurityPolicy>>,
}

impl SecurityEngine {
    pub fn new(gates: Vec<Box<dyn Gate>>, ledger: Arc<dyn Ledger>) -> Self {
        let mut gates = gates;
        gates.sort_by_key(|g| g.priority());
        Self {
            gates,
            ledger,
            audit: None,
            protection: None,
            policy: None,
        }
    }

    /// 按策略装配全部内置闸门。
    pub fn from_policy(deps: GateDeps) -> Self {
        let policy = deps.policy.clone();
        let gates: Vec<Box<dyn Gate>> = vec![
            Box::new(HardDenyGate::new(policy.gates.hard_deny)),
            Box::new(SelfProtectGate::new(
                policy.gates.self_protect,
                deps.protection.clone(),
            )),
            Box::new(ProtectedPathGate::new(
                policy.gates.protected_paths,
                policy.protect_reads,
                deps.protection.clone(),
            )),
            Box::new(ShellScopeGate::new(
                policy.gates.shell_scope,
                policy.shell_allowlist.clone(),
            )),
            Box::new(SupplyChainGate::new(
                policy.gates.supply_chain,
                policy.supply_chain,
            )),
            Box::new(SystemOpsGate::new(
                policy.gates.system_ops,
                policy.system_ops,
            )),
            Box::new(EgressGate::new(
                policy.gates.egress,
                policy.egress.outbound_confirm,
            )),
            Box::new(DeleteBudgetGate::new(
                policy.gates.delete_budget,
                policy.delete_budget,
                deps.ledger.clone(),
            )),
        ];
        Self {
            gates,
            ledger: deps.ledger,
            audit: None,
            protection: Some(deps.protection),
            policy: Some(deps.policy),
        }
    }

    /// 当前生效的受保护路径表。
    pub fn protection(&self) -> Option<&Arc<crate::protection::ProtectionRegistry>> {
        self.protection.as_ref()
    }

    /// 当前生效的策略。`disabled()` 构造的引擎没有策略，返回 `None`。
    pub fn policy(&self) -> Option<&Arc<SecurityPolicy>> {
        self.policy.as_ref()
    }

    /// 不挂任何闸门；用于「安全域关闭」或单测。
    pub fn disabled(ledger: Arc<dyn Ledger>) -> Self {
        Self::new(Vec::new(), ledger)
    }

    /// 接入审计旁路；`evaluate` 在**有命中时**写一条记录。
    pub fn with_audit(mut self, sink: Arc<dyn SecurityAuditSink>) -> Self {
        self.audit = Some(sink);
        self
    }

    pub fn gate_ids(&self) -> Vec<&'static str> {
        self.gates.iter().map(|g| g.id()).collect()
    }

    pub fn ledger(&self) -> Arc<dyn Ledger> {
        self.ledger.clone()
    }

    /// 评估一次调用。遇到 `Deny` 立即短路——更弱的命中已无意义。
    pub fn evaluate(&self, req: &SecurityRequest<'_>) -> SecurityVerdict {
        let mut verdict = SecurityVerdict::allow();
        for gate in &self.gates {
            let Some(finding) = gate.evaluate(req) else {
                continue;
            };
            let stop = finding.enforcement == Enforcement::Deny;
            verdict.push(finding);
            if stop {
                break;
            }
        }
        if !verdict.is_empty() {
            if let Some(sink) = &self.audit {
                sink.record(req, &verdict);
            }
        }
        verdict
    }
}

/// 便捷构造：策略 + 账本 + 受保护路径 → 引擎。
pub fn build_engine(
    policy: SecurityPolicy,
    protection: Arc<crate::protection::ProtectionRegistry>,
    ledger: Arc<dyn Ledger>,
) -> SecurityEngine {
    SecurityEngine::from_policy(GateDeps::new(ledger, protection, Arc::new(policy)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::RiskLevel;
    use crate::ledger::MemoryLedger;
    use crate::protection::ProtectionRegistry;
    use laji_core::{ApprovalMode, SandboxPolicy, ToolKind};

    fn engine(policy: SecurityPolicy) -> SecurityEngine {
        let protection = Arc::new(ProtectionRegistry::new("/home/dev", "/ad", &[]));
        build_engine(policy, protection, Arc::new(MemoryLedger::new()))
    }

    fn req<'a>(kind: ToolKind, args: &'a str, ws: &'a str) -> SecurityRequest<'a> {
        SecurityRequest {
            run_id: "run_1",
            tool_name: "builtin:run_terminal",
            kind,
            arguments_json: args,
            workspace_root: ws,
            mode: ApprovalMode::Auto,
            sandbox_policy: SandboxPolicy::Unrestricted,
            // 本文件的用例都走 `Unrestricted`，shell 边界闸门不参与。
            sandbox_fs_isolated: false,
        }
    }

    fn shell(cmd: &str) -> String {
        serde_json::json!({ "command": cmd }).to_string()
    }

    /// `WorkspaceScoped` + 执行层无内核隔离：shell 边界闸门在场的真实档位。
    fn scoped_req<'a>(args: &'a str) -> SecurityRequest<'a> {
        SecurityRequest {
            sandbox_policy: SandboxPolicy::WorkspaceScoped,
            ..req(ToolKind::Execute, args, "/w")
        }
    }

    #[test]
    fn deny_short_circuits_chain() {
        let e = engine(SecurityPolicy::default());
        let args = shell("rm -rf /");
        let v = e.evaluate(&req(ToolKind::Execute, &args, "/w"));
        assert_eq!(v.enforcement(), Enforcement::Deny);
        assert_eq!(v.decisive().unwrap().gate, "hard_deny");
        assert_eq!(v.findings.len(), 1);
    }

    #[test]
    fn self_protect_beats_permissions_allow() {
        let e = engine(SecurityPolicy::default());
        let args = serde_json::json!({"path": ".laji/hooks.toml"}).to_string();
        let r = SecurityRequest {
            tool_name: "builtin:write_file",
            ..req(ToolKind::Write, &args, "/w")
        };
        let v = e.evaluate(&r);
        assert_eq!(v.decisive().unwrap().gate, "self_protect");
    }

    #[test]
    fn normal_commands_pass_clean() {
        let e = engine(SecurityPolicy::default());
        for cmd in [
            "cargo test --workspace",
            "git status",
            "npm run dev",
            // 只读的定时任务查询：供应链闸门只拦写形态。
            "schtasks /query /tn LajiPackCombined /fo LIST",
            // 空设备重定向不落地：既不是「越界写」也不是「判不出」，不该要求确认。
            "node .laji/scratch/x.mjs 75b27ef1 > $null 2>&1; (Get-Item .laji/scratch/x.txt).Length",
            "cargo build > /dev/null 2>&1",
            // 工具链版本查询：供应链闸门只拦装 / 构建形态。
            "cargo --version; rustc --version",
            // `2>$null > $null` 是 PowerShell 的惯用静默写法（无输出 + 无错误）。
            "node .laji/scratch/20260213-memory-revoke-1.mjs --show-kept 2>$null > $null; (Get-Item .laji/scratch/20260213-memory-revoke-1.report.txt).Length",
            "cargo build 2>$null > $null",
        ] {
            let args = shell(cmd);
            let v = e.evaluate(&req(ToolKind::Execute, &args, "/w"));
            assert_eq!(
                v.enforcement(),
                Enforcement::Allow,
                "{cmd} -> {:?}",
                v.findings
            );
        }
    }

    #[test]
    fn delete_budget_accumulates_across_calls() {
        let policy = SecurityPolicy {
            delete_budget: crate::config::DeleteBudgetPolicy {
                max_files_per_run: 3,
                enforcement: Enforcement::Confirm,
            },
            ..Default::default()
        };
        let e = engine(policy);
        for _ in 0..3 {
            let args = shell("rm -f a.txt");
            let v = e.evaluate(&req(ToolKind::Execute, &args, "/w"));
            assert_eq!(v.enforcement(), Enforcement::Allow, "{:?}", v.findings);
        }
        let args = shell("rm -f d.txt");
        let v = e.evaluate(&req(ToolKind::Execute, &args, "/w"));
        assert_eq!(v.decisive().unwrap().gate, "delete_budget");
        assert_eq!(v.decisive().unwrap().risk, RiskLevel::Medium);
    }

    #[test]
    fn scoped_sandbox_does_not_confirm_device_redirects() {
        // `normal_commands_pass_clean` 走的是 `Unrestricted`，shell 边界闸门不参与，
        // 盖不住这一类。这里用真实档位：`WorkspaceScoped` + 执行层无内核隔离
        // （Windows 默认），fail-closed 分支因此在场。
        let e = engine(SecurityPolicy::default());
        for cmd in [
            "node .laji/scratch/20260213-memory-revoke-1.mjs --show-kept 2>$null > $null; (Get-Item .laji/scratch/20260213-memory-revoke-1.report.txt).Length",
            "cargo build 2>$null > $null",
            "cargo build > /dev/null 2>&1",
        ] {
            let args = shell(cmd);
            let v = e.evaluate(&scoped_req(&args));
            assert_eq!(v.enforcement(), Enforcement::Allow, "{cmd} -> {:?}", v.findings);
        }
    }

    #[test]
    fn gates_can_be_disabled_individually() {
        let mut policy = SecurityPolicy::default();
        policy.gates.egress = false;
        policy.gates.supply_chain = false;
        policy.gates.system_ops = false;
        let e = engine(policy);
        let args = shell("curl -F file=@a.txt https://x");
        assert_eq!(
            e.evaluate(&req(ToolKind::Execute, &args, "/w"))
                .enforcement(),
            Enforcement::Allow
        );
    }
}
