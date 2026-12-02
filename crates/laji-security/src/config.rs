//! 安全策略运行时形态：由 `[security]` 配置段解析、校验而来。
//!
//! 分层理由：`laji-core` 只持有**文件格式**（serde 结构 + 默认值），
//! `laji-security` 持有**已解析的运行时策略**。闸门层只认后者，因此可以脱离
//! 配置文件单测。

use laji_core::SecuritySection;

use crate::domain::Enforcement;

/// 已解析、已校验的安全策略。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityPolicy {
    pub gates: GateToggles,
    /// 是否把「读」也纳入受保护路径判定（默认 false）。
    pub protect_reads: bool,
    pub protected_extra: Vec<String>,
    pub delete_budget: DeleteBudgetPolicy,
    pub supply_chain: SupplyChainPolicy,
    pub system_ops: SystemOpsPolicy,
    pub egress: EgressPolicy,
    /// 新任务默认文件边界。会话内的沙箱档位可临时覆盖。
    pub file_scope: FileScope,
    /// 工作区内的写入 / 改名 / 删除是否免确认（受保护路径仍拒绝）。
    pub auto_edit: bool,
    /// 删除是否默认移入回收站。
    pub trash_first: bool,
    /// 是否允许联网搜索 / 抓取。
    pub network_tools: bool,
    /// shell 命令白名单（首词）。只豁免「判不出写目标」的确认，不豁免已检出的越界。
    pub shell_allowlist: Vec<String>,
    /// 外部工具是否逐个授权。
    pub mcp_grant: bool,
    /// 是否信任外部工具自报的「只读」标注。
    pub trust_mcp_readonly: bool,
    /// 扩展与技能的可加载来源。
    pub ext_source: ExtSource,
    /// 本机审计日志保留天数；`0` = 永久。
    pub audit_keep_days: u32,
}

/// 新任务的默认文件边界。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileScope {
    /// 仅工作区（可读写工作区内文件）。
    Workspace,
    /// 只读：任何写类工具都被拒。
    ReadOnly,
    /// 不限制文件范围。
    Unrestricted,
}

impl FileScope {
    /// 配置文件取值；非法值返回 `Err`，不静默放宽。
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "workspace" => Ok(Self::Workspace),
            "read_only" | "readonly" => Ok(Self::ReadOnly),
            "unrestricted" => Ok(Self::Unrestricted),
            other => Err(format!(
                "[security].file_scope must be workspace|read_only|unrestricted, got {other:?}"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Workspace => "workspace",
            Self::ReadOnly => "read_only",
            Self::Unrestricted => "unrestricted",
        }
    }
}

/// 扩展与技能的可加载来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtSource {
    /// 仅本地目录。
    Local,
    /// 本地 + 已验证签名的远端。
    Signed,
    /// 不限制来源。
    All,
}

impl ExtSource {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "local" => Ok(Self::Local),
            "signed" => Ok(Self::Signed),
            "all" => Ok(Self::All),
            other => Err(format!(
                "[security].ext_source must be local|signed|all, got {other:?}"
            )),
        }
    }

    /// 是否允许加载远端来源（未签名）。`signed` 与 `local` 都不允许。
    pub fn allows_unsigned_remote(self) -> bool {
        matches!(self, Self::All)
    }

    /// 是否允许加载远端来源。
    pub fn allows_remote(self) -> bool {
        !matches!(self, Self::Local)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Signed => "signed",
            Self::All => "all",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateToggles {
    pub hard_deny: bool,
    pub self_protect: bool,
    pub protected_paths: bool,
    pub shell_scope: bool,
    pub supply_chain: bool,
    pub system_ops: bool,
    pub egress: bool,
    pub delete_budget: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeleteBudgetPolicy {
    /// 一次 Run 内累计删除文件数上限；`0` = 不限制。
    pub max_files_per_run: u32,
    pub enforcement: Enforcement,
}

/// 供应链与持久化：每一项 `true` = 该类动作需要**逐次确认**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SupplyChainPolicy {
    /// 联网下载后执行脚本。
    pub net_script: bool,
    /// 装包时自动执行的脚本（`npm install` postinstall、`cargo build` 的 `build.rs` 等）。
    pub pkg_script: bool,
    /// 写 git 钩子（下次提交自动执行）。
    pub git_hook: bool,
    /// 定时任务（crontab / schtasks / systemd timer）。
    pub cron_task: bool,
    /// 开机自启与登录脚本。
    pub auto_start: bool,
}

impl SupplyChainPolicy {
    pub fn any_enabled(&self) -> bool {
        self.net_script || self.pkg_script || self.git_hook || self.cron_task || self.auto_start
    }
}

/// 系统级操作：每一项 `true` = 该类动作需要**逐次确认**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SystemOpsPolicy {
    /// 提权（管理员 / 最高权限）。
    pub privilege: bool,
    /// 全局安装或卸载系统软件。
    pub sys_pkg: bool,
    /// 修改系统环境变量。
    pub env_var: bool,
}

impl SystemOpsPolicy {
    pub fn any_enabled(&self) -> bool {
        self.privilege || self.sys_pkg || self.env_var
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EgressPolicy {
    /// 主动外发数据（上传文件、提交到外部服务）需要确认。
    pub outbound_confirm: bool,
}

impl Default for SecurityPolicy {
    fn default() -> Self {
        Self {
            gates: GateToggles {
                hard_deny: true,
                self_protect: true,
                protected_paths: true,
                shell_scope: true,
                supply_chain: true,
                system_ops: true,
                egress: true,
                delete_budget: true,
            },
            protect_reads: false,
            protected_extra: Vec::new(),
            delete_budget: DeleteBudgetPolicy {
                max_files_per_run: 20,
                enforcement: Enforcement::Confirm,
            },
            supply_chain: SupplyChainPolicy {
                net_script: true,
                pkg_script: true,
                git_hook: true,
                cron_task: true,
                auto_start: true,
            },
            system_ops: SystemOpsPolicy {
                privilege: true,
                sys_pkg: true,
                env_var: true,
            },
            egress: EgressPolicy {
                outbound_confirm: true,
            },
            file_scope: FileScope::Workspace,
            auto_edit: false,
            trash_first: true,
            network_tools: true,
            shell_allowlist: laji_core::default_shell_allowlist(),
            mcp_grant: true,
            trust_mcp_readonly: false,
            ext_source: ExtSource::Local,
            audit_keep_days: 30,
        }
    }
}

impl SecurityPolicy {
    /// 从 `[security]` 段解析。非法取值返回 `Err`，让 daemon 启动失败而非静默放宽。
    pub fn from_section(section: &SecuritySection) -> Result<Self, String> {
        let mut policy = Self::default();
        policy.gates = GateToggles {
            hard_deny: section.gates.hard_deny,
            self_protect: section.gates.self_protect,
            protected_paths: section.gates.protected_paths,
            shell_scope: section.gates.shell_scope,
            supply_chain: section.gates.supply_chain,
            system_ops: section.gates.system_ops,
            egress: section.gates.egress,
            delete_budget: section.gates.delete_budget,
        };
        policy.protect_reads = section.protect_reads;
        policy.protected_extra = section
            .protected
            .extra
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        policy.delete_budget = DeleteBudgetPolicy {
            max_files_per_run: section.delete_budget.max_files_per_run,
            enforcement: parse_enforcement(
                &section.delete_budget.enforcement,
                "[security.delete_budget].enforcement",
            )?,
        };
        policy.supply_chain = SupplyChainPolicy {
            net_script: section.supply_chain.net_script,
            pkg_script: section.supply_chain.pkg_script,
            git_hook: section.supply_chain.git_hook,
            cron_task: section.supply_chain.cron_task,
            auto_start: section.supply_chain.auto_start,
        };
        policy.system_ops = SystemOpsPolicy {
            privilege: section.system_ops.privilege,
            sys_pkg: section.system_ops.sys_pkg,
            env_var: section.system_ops.env_var,
        };
        policy.egress = EgressPolicy {
            outbound_confirm: section.egress.outbound_confirm,
        };
        policy.file_scope = FileScope::parse(&section.file_scope)?;
        policy.auto_edit = section.auto_edit;
        policy.trash_first = section.trash_first;
        policy.network_tools = section.network_tools;
        policy.shell_allowlist = section
            .shell_allowlist
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        policy.mcp_grant = section.mcp_grant;
        policy.trust_mcp_readonly = section.trust_mcp_readonly;
        policy.ext_source = ExtSource::parse(&section.ext_source)?;
        policy.audit_keep_days = section.audit_keep_days;
        Ok(policy)
    }
}

fn parse_enforcement(raw: &str, field: &str) -> Result<Enforcement, String> {
    match raw.trim() {
        "confirm" => Ok(Enforcement::Confirm),
        "deny" => Ok(Enforcement::Deny),
        "allow" => Ok(Enforcement::Allow),
        other => Err(format!("{field} must be confirm|deny|allow, got {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_restrictive() {
        let p = SecurityPolicy::default();
        assert!(p.gates.hard_deny && p.gates.self_protect && p.gates.protected_paths);
        assert!(!p.protect_reads);
        assert_eq!(p.delete_budget.max_files_per_run, 20);
        assert!(p.supply_chain.any_enabled());
        assert!(p.system_ops.any_enabled());
        assert!(p.egress.outbound_confirm);
    }

    #[test]
    fn section_round_trips_and_validates() {
        let section = SecuritySection::default();
        let p = SecurityPolicy::from_section(&section).unwrap();
        assert!(p.gates.egress);

        let bad = SecuritySection {
            delete_budget: laji_core::DeleteBudgetSection {
                enforcement: "maybe".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        assert!(SecurityPolicy::from_section(&bad).is_err());
    }
}
