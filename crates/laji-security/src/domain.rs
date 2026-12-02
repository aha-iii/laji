//! 安全域模型：**纯数据，无 IO、无策略**。
//!
//! 分层约定（自下而上）：`domain` → `rules` / `protection` / `cmd` → `gates` → `engine`。
//! 上层可依赖下层，反之不可；`gates` 之间互不依赖。

use laji_core::{ApprovalMode, SandboxPolicy, ToolKind};

/// 判定强度。`Ord` 由声明顺序决定：`Allow < Confirm < Deny`，
/// 因此 `findings.iter().max()` 即「最严结论」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Enforcement {
    /// 不干预，交给下游（权限链）决定。
    Allow,
    /// 可以放行，但必须逐次确认。
    Confirm,
    /// 直接拒绝，不提供「仍然继续」。
    Deny,
}

impl Enforcement {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Confirm => "confirm",
            Self::Deny => "deny",
        }
    }
}

/// 风险等级，仅用于呈现与审计排序；不参与判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum RiskLevel {
    Low,
    Medium,
    High,
    /// 一次授权换永久执行 / 可绕过全部门控的动作。
    Critical,
}

impl RiskLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Critical => "critical",
        }
    }
}

/// 单个闸门的命中记录。
///
/// `gate` 是稳定机器可读标识（用于审计、事件回灌与 UI 归因）；`rule` 是命中的具体条目
/// （路径或规则文本），`detail` 是给用户看的一句话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub gate: &'static str,
    pub enforcement: Enforcement,
    pub risk: RiskLevel,
    pub rule: String,
    pub detail: String,
}

impl Finding {
    pub fn deny(
        gate: &'static str,
        risk: RiskLevel,
        rule: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            gate,
            enforcement: Enforcement::Deny,
            risk,
            rule: rule.into(),
            detail: detail.into(),
        }
    }

    pub fn confirm(
        gate: &'static str,
        risk: RiskLevel,
        rule: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            gate,
            enforcement: Enforcement::Confirm,
            risk,
            rule: rule.into(),
            detail: detail.into(),
        }
    }
}

/// 一次工具调用的安全评估输入。
///
/// 与 [`laji_core::PolicyRequest`] 的区别：安全域需要 `run_id`（Run 级预算）与
/// `workspace_root`（相对路径解析），这两项对权限链本身无用。
#[derive(Debug, Clone, Copy)]
pub struct SecurityRequest<'a> {
    pub run_id: &'a str,
    pub tool_name: &'a str,
    pub kind: ToolKind,
    pub arguments_json: &'a str,
    /// 工作区根的**绝对路径字符串**；空串 = 未知（此时相对路径不做工作区解析）。
    pub workspace_root: &'a str,
    pub mode: ApprovalMode,
    pub sandbox_policy: SandboxPolicy,
    /// 本次 Run 的执行层**是否已由内核 / 容器保证工作区写边界**。
    ///
    /// 来自 `laji_core::SandboxCapability::fs_write_scoped`。`false` 时 shell 边界闸门
    /// 走 fail-closed——没有内核兜底，策略层就不能把「判不出」当成「没越界」。
    pub sandbox_fs_isolated: bool,
}

impl<'a> SecurityRequest<'a> {
    /// 惰性解析参数；非法 JSON 返回 `None`（不 panic，不做二次判定）。
    pub fn args(&self) -> Option<serde_json::Value> {
        serde_json::from_str(self.arguments_json).ok()
    }

    /// 取顶层字符串参数。
    pub fn arg_str(&self, key: &str) -> Option<String> {
        self.args()?.get(key)?.as_str().map(str::to_string)
    }

    /// `run_terminal` 类工具的 `command` 参数；非执行类工具返回 `None`。
    pub fn command(&self) -> Option<String> {
        if self.kind != ToolKind::Execute {
            return None;
        }
        self.arg_str("command")
    }

    /// 工具参数里**声明**的全部路径，取 [`Self::target_paths`] 的超集。
    ///
    /// 外部（MCP）工具的路径参数键名各家不一，内置工具的 `path` 约定盖不住，因此这里
    /// 额外认几个明确表示路径的别名（字符串或字符串数组）。仅供安全闸门使用：
    /// 漏一个路径 = 少拦一次，多认一个字符串 = 多拦一次，后者更接近 fail-closed。
    pub fn declared_paths(&self) -> Vec<String> {
        const PATH_KEYS: &[&str] = &[
            "file",
            "filePath",
            "file_path",
            "filepath",
            "files",
            "paths",
            "dir",
            "directory",
        ];
        let mut out = self.target_paths();
        let Some(args) = self.args() else {
            return out;
        };
        for key in PATH_KEYS {
            match args.get(*key) {
                Some(serde_json::Value::String(s)) => out.push(s.clone()),
                Some(serde_json::Value::Array(items)) => {
                    out.extend(items.iter().filter_map(|v| v.as_str()).map(str::to_string));
                }
                _ => {}
            }
        }
        out
    }

    /// 路径类工具的目标参数。约定：写/删工具用 `path`（`apply_patch` 用 `ops[].path`）。
    pub fn target_paths(&self) -> Vec<String> {
        let mut out = Vec::new();
        let Some(args) = self.args() else {
            return out;
        };
        if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
            out.push(p.to_string());
        }
        if let Some(ops) = args.get("ops").and_then(|v| v.as_array()) {
            for op in ops {
                for key in ["path", "from", "to"] {
                    if let Some(p) = op.get(key).and_then(|v| v.as_str()) {
                        out.push(p.to_string());
                    }
                }
            }
        }
        out
    }
}

/// 整条安全链的结论。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SecurityVerdict {
    /// 全部命中（含 `Allow` 级留痕），按闸门优先级顺序排列。
    pub findings: Vec<Finding>,
}

impl SecurityVerdict {
    pub fn allow() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.findings.is_empty()
    }

    /// 最严结论；无命中 = `Allow`。
    pub fn enforcement(&self) -> Enforcement {
        self.findings
            .iter()
            .map(|f| f.enforcement)
            .max()
            .unwrap_or(Enforcement::Allow)
    }

    /// 决定结论的那条命中（并列取风险最高者）。
    pub fn decisive(&self) -> Option<&Finding> {
        let target = self.enforcement();
        self.findings
            .iter()
            .filter(|f| f.enforcement == target)
            .max_by_key(|f| f.risk)
    }

    pub fn push(&mut self, finding: Finding) {
        self.findings.push(finding);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforcement_orders_by_severity() {
        assert!(Enforcement::Deny > Enforcement::Confirm);
        assert!(Enforcement::Confirm > Enforcement::Allow);
    }

    #[test]
    fn verdict_picks_worst_finding() {
        let mut v = SecurityVerdict::allow();
        v.push(Finding::confirm("a", RiskLevel::Low, "r1", "d1"));
        v.push(Finding::deny("b", RiskLevel::High, "r2", "d2"));
        v.push(Finding::confirm("c", RiskLevel::Critical, "r3", "d3"));
        assert_eq!(v.enforcement(), Enforcement::Deny);
        assert_eq!(v.decisive().unwrap().gate, "b");
    }

    #[test]
    fn declared_paths_covers_mcp_aliases() {
        let req = SecurityRequest {
            run_id: "r",
            tool_name: "mcp:srv:read",
            kind: ToolKind::ReadOnly,
            arguments_json: r#"{"file":"/etc/hosts","paths":["a","b"]}"#,
            workspace_root: "/ws",
            mode: ApprovalMode::Ask,
            sandbox_policy: SandboxPolicy::Unspecified,
            sandbox_fs_isolated: false,
        };
        let paths = req.declared_paths();
        assert!(paths.contains(&"/etc/hosts".to_string()), "{paths:?}");
        assert!(paths.contains(&"a".to_string()), "{paths:?}");
        assert!(paths.contains(&"b".to_string()), "{paths:?}");
    }

    #[test]
    fn target_paths_reads_patch_ops() {
        let args = r#"{"ops":[{"path":"a.rs","to":"b.rs"},{"path":"c.rs"}]}"#;
        let req = SecurityRequest {
            run_id: "r",
            tool_name: "builtin:apply_patch",
            kind: ToolKind::Write,
            arguments_json: args,
            workspace_root: "",
            mode: ApprovalMode::Ask,
            sandbox_policy: SandboxPolicy::Unspecified,
            sandbox_fs_isolated: false,
        };
        let paths = req.target_paths();
        assert!(paths.contains(&"a.rs".to_string()));
        assert!(paths.contains(&"b.rs".to_string()));
        assert!(paths.contains(&"c.rs".to_string()));
    }
}
