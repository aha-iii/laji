//! 工作区级配置：`<workspace>/.laji/config.toml`。
//!
//! 语义只有一条：**只能收紧，不能放宽**。工作区配置随仓库一起分发，属于外部输入；
//! 「clone 一个仓库即提权」是这类功能最容易引入的洞，所以这里不做「工作区覆盖全局」，
//! 而是逐字段取更严的一侧，试图放宽的键记进 [`TightenReport::rejected`] 后忽略。
//!
//! 判定必须基于**文件里显式出现的键**，不能基于反序列化后的默认值。`protect_reads`
//! 的默认值是 `false`，若按默认值合并，一个没写这个键的工作区文件会把全局的 `true`
//! 冲成 `false`——那正好是放宽。因此本模块所有字段都是 `Option<T>`。

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::config::{AgentConfigFile, PermissionsSection, SecuritySection};
use crate::error::{AgentError, AgentResult};

/// 相对工作区根的配置路径。
pub const WORKSPACE_CONFIG_REL: &str = ".laji/config.toml";

pub fn workspace_config_path(workspace: &Path) -> PathBuf {
    workspace.join(WORKSPACE_CONFIG_REL)
}

/// 合并结果：哪些键生效了，哪些键因为会放宽而被拒。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TightenReport {
    pub applied: Vec<String>,
    pub rejected: Vec<String>,
}

impl TightenReport {
    pub fn is_empty(&self) -> bool {
        self.applied.is_empty() && self.rejected.is_empty()
    }
}

/// 读工作区配置；文件不存在返回 `None`。
///
/// 格式错误直接报错而不是静默忽略：一个写坏的收紧文件被当成「没配置」，用户会以为
/// 已经加固过了。
pub fn load_workspace_config(workspace: &Path) -> AgentResult<Option<WorkspaceConfig>> {
    let path = workspace_config_path(workspace);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(AgentError::Other(format!(
                "读取 {} 失败: {error}",
                path.display()
            )))
        }
    };
    let config: WorkspaceConfig = toml::from_str(&raw)
        .map_err(|error| AgentError::Other(format!("解析 {} 失败: {error}", path.display())))?;
    Ok(Some(config))
}

/// `deny_unknown_fields`：只允许收紧语义明确的键。写了 `[model]` 这类键会直接报错，
/// 而不是「看起来生效了其实没有」。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceConfig {
    #[serde(default)]
    pub permissions: Option<WorkspacePermissions>,
    #[serde(default)]
    pub security: Option<WorkspaceSecurity>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspacePermissions {
    pub mode: Option<String>,
    pub allow: Option<Vec<String>>,
    pub deny: Option<Vec<String>>,
    pub network_confirm: Option<bool>,
    pub network_allow_domains: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSecurity {
    pub gates: Option<WorkspaceGates>,
    pub protect_reads: Option<bool>,
    pub protected: Option<WorkspaceProtected>,
    pub delete_budget: Option<WorkspaceDeleteBudget>,
    pub supply_chain: Option<WorkspaceSupplyChain>,
    pub system_ops: Option<WorkspaceSystemOps>,
    pub egress: Option<WorkspaceEgress>,
    pub file_scope: Option<String>,
    pub auto_edit: Option<bool>,
    pub trash_first: Option<bool>,
    pub network_tools: Option<bool>,
    pub shell_allowlist: Option<Vec<String>>,
    pub mcp_grant: Option<bool>,
    pub trust_mcp_readonly: Option<bool>,
    pub ext_source: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceGates {
    pub hard_deny: Option<bool>,
    pub self_protect: Option<bool>,
    pub protected_paths: Option<bool>,
    pub shell_scope: Option<bool>,
    pub supply_chain: Option<bool>,
    pub system_ops: Option<bool>,
    pub egress: Option<bool>,
    pub delete_budget: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceProtected {
    pub extra: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceDeleteBudget {
    pub max_files_per_run: Option<u32>,
    pub enforcement: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSupplyChain {
    pub net_script: Option<bool>,
    pub pkg_script: Option<bool>,
    pub git_hook: Option<bool>,
    pub cron_task: Option<bool>,
    pub auto_start: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSystemOps {
    pub privilege: Option<bool>,
    pub sys_pkg: Option<bool>,
    pub env_var: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceEgress {
    pub outbound_confirm: Option<bool>,
}

impl WorkspaceConfig {
    /// 把本工作区的收紧意图叠加到 `config` 上；放宽意图被拒绝并记录。
    pub fn tighten(&self, config: &mut AgentConfigFile) -> TightenReport {
        let mut report = TightenReport::default();
        if let Some(perms) = &self.permissions {
            perms.tighten(&mut config.permissions, &mut report);
        }
        if let Some(security) = &self.security {
            security.tighten(&mut config.security, &mut report);
        }
        report
    }
}

impl WorkspacePermissions {
    fn tighten(&self, target: &mut PermissionsSection, report: &mut TightenReport) {
        if let Some(mode) = &self.mode {
            tighten_mode(target, mode, report);
        }
        // allow 是放行清单：只能删、不能加。
        if let Some(list) = &self.allow {
            let (rules, invalid) = split_rules(list, "permissions.allow");
            intersect(&mut target.allow, &rules, "permissions.allow", report);
            report.rejected.extend(invalid);
        }
        if let Some(list) = &self.deny {
            let (rules, invalid) = split_rules(list, "permissions.deny");
            union(&mut target.deny, &rules, "permissions.deny", report);
            report.rejected.extend(invalid);
        }
        raise(
            &mut target.network_confirm,
            self.network_confirm,
            "permissions.network_confirm",
            report,
        );
        if let Some(list) = &self.network_allow_domains {
            intersect(
                &mut target.network_allow_domains,
                list,
                "permissions.network_allow_domains",
                report,
            );
        }
    }
}

impl WorkspaceSecurity {
    fn tighten(&self, target: &mut SecuritySection, report: &mut TightenReport) {
        if let Some(gates) = &self.gates {
            raise(&mut target.gates.hard_deny, gates.hard_deny, "security.gates.hard_deny", report);
            raise(
                &mut target.gates.self_protect,
                gates.self_protect,
                "security.gates.self_protect",
                report,
            );
            raise(
                &mut target.gates.protected_paths,
                gates.protected_paths,
                "security.gates.protected_paths",
                report,
            );
            raise(
                &mut target.gates.shell_scope,
                gates.shell_scope,
                "security.gates.shell_scope",
                report,
            );
            raise(
                &mut target.gates.supply_chain,
                gates.supply_chain,
                "security.gates.supply_chain",
                report,
            );
            raise(
                &mut target.gates.system_ops,
                gates.system_ops,
                "security.gates.system_ops",
                report,
            );
            raise(&mut target.gates.egress, gates.egress, "security.gates.egress", report);
            raise(
                &mut target.gates.delete_budget,
                gates.delete_budget,
                "security.gates.delete_budget",
                report,
            );
        }
        raise(&mut target.protect_reads, self.protect_reads, "security.protect_reads", report);
        // 受保护路径只能加，不能移除内置清单。
        if let Some(protected) = &self.protected {
            if let Some(extra) = &protected.extra {
                union(&mut target.protected.extra, extra, "security.protected.extra", report);
            }
        }
        if let Some(budget) = &self.delete_budget {
            if let Some(max) = budget.max_files_per_run {
                lower_budget(&mut target.delete_budget.max_files_per_run, max, report);
            }
            if let Some(enforcement) = &budget.enforcement {
                tighten_enforcement(target, enforcement, report);
            }
        }
        if let Some(sc) = &self.supply_chain {
            raise(&mut target.supply_chain.net_script, sc.net_script, "security.supply_chain.net_script", report);
            raise(&mut target.supply_chain.pkg_script, sc.pkg_script, "security.supply_chain.pkg_script", report);
            raise(&mut target.supply_chain.git_hook, sc.git_hook, "security.supply_chain.git_hook", report);
            raise(&mut target.supply_chain.cron_task, sc.cron_task, "security.supply_chain.cron_task", report);
            raise(&mut target.supply_chain.auto_start, sc.auto_start, "security.supply_chain.auto_start", report);
        }
        if let Some(so) = &self.system_ops {
            raise(&mut target.system_ops.privilege, so.privilege, "security.system_ops.privilege", report);
            raise(&mut target.system_ops.sys_pkg, so.sys_pkg, "security.system_ops.sys_pkg", report);
            raise(&mut target.system_ops.env_var, so.env_var, "security.system_ops.env_var", report);
        }
        if let Some(egress) = &self.egress {
            raise(&mut target.egress.outbound_confirm, egress.outbound_confirm, "security.egress.outbound_confirm", report);
        }
        if let Some(scope) = &self.file_scope {
            tighten_rank(&mut target.file_scope, scope, file_scope_rank, "security.file_scope", report);
        }
        lower(&mut target.auto_edit, self.auto_edit, "security.auto_edit", report);
        raise(&mut target.trash_first, self.trash_first, "security.trash_first", report);
        lower(&mut target.network_tools, self.network_tools, "security.network_tools", report);
        // 白名单是「豁免」清单：只能删、不能加。
        if let Some(list) = &self.shell_allowlist {
            intersect(&mut target.shell_allowlist, list, "security.shell_allowlist", report);
        }
        raise(&mut target.mcp_grant, self.mcp_grant, "security.mcp_grant", report);
        lower(
            &mut target.trust_mcp_readonly,
            self.trust_mcp_readonly,
            "security.trust_mcp_readonly",
            report,
        );
        if let Some(source) = &self.ext_source {
            tighten_rank(&mut target.ext_source, source, ext_source_rank, "security.ext_source", report);
        }
    }
}

/// 规则条目必须是 `tool:` / `shell:` 前缀。
///
/// 写错一条会让整个治理链构建失败（上层只能退回全局链），等于把本工作区所有收紧
/// 一起丢掉。所以在合并阶段就把非法条目挑出来记入 `rejected`，只丢那一条。
fn split_rules(list: &[String], name: &str) -> (Vec<String>, Vec<String>) {
    let mut rules = Vec::new();
    let mut invalid = Vec::new();
    for entry in list {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        if entry.starts_with("tool:") || entry.starts_with("shell:") {
            rules.push(entry.to_string());
        } else {
            invalid.push(name.to_string());
        }
    }
    (rules, invalid)
}

/// 「true 更严」的布尔：只在把 false 抬成 true 时生效。
fn raise(target: &mut bool, want: Option<bool>, name: &str, report: &mut TightenReport) {
    match want {
        Some(true) if !*target => {
            *target = true;
            report.applied.push(name.to_string());
        }
        Some(false) if *target => report.rejected.push(name.to_string()),
        _ => {}
    }
}

/// 「false 更严」的布尔：只在把 true 降成 false 时生效。
fn lower(target: &mut bool, want: Option<bool>, name: &str, report: &mut TightenReport) {
    match want {
        Some(false) if *target => {
            *target = false;
            report.applied.push(name.to_string());
        }
        Some(true) if !*target => report.rejected.push(name.to_string()),
        _ => {}
    }
}

/// 清单类收紧：并集（用于 deny / protected.extra）。
fn union(target: &mut Vec<String>, want: &[String], name: &str, report: &mut TightenReport) {
    let mut added = false;
    for item in want {
        let item = item.trim();
        if item.is_empty() || target.iter().any(|t| t == item) {
            continue;
        }
        target.push(item.to_string());
        added = true;
    }
    if added {
        report.applied.push(name.to_string());
    }
}

/// 清单类收紧：交集（用于 allow / shell_allowlist / 域名白名单）。
/// 试图新增全局里没有的条目属于放宽，记录下来但不采纳。
fn intersect(target: &mut Vec<String>, want: &[String], name: &str, report: &mut TightenReport) {
    let before = target.len();
    target.retain(|t| want.iter().any(|w| w.trim() == t));
    let removed = before - target.len();
    let attempted_add = want
        .iter()
        .map(|w| w.trim())
        .any(|w| !w.is_empty() && !target.iter().any(|t| t == w));
    if removed > 0 {
        report.applied.push(name.to_string());
    }
    if attempted_add {
        report.rejected.push(name.to_string());
    }
}

fn mode_rank(mode: &str) -> Option<u8> {
    Some(match mode {
        "debug" => 0,
        "auto" => 1,
        "ask" => 2,
        "plan" => 3,
        "read_only" | "readonly" => 4,
        _ => return None,
    })
}

fn file_scope_rank(scope: &str) -> Option<u8> {
    Some(match scope {
        "read_only" | "readonly" => 0,
        "workspace" => 1,
        "unrestricted" => 2,
        _ => return None,
    })
}

fn ext_source_rank(source: &str) -> Option<u8> {
    Some(match source {
        "local" => 0,
        "signed" => 1,
        "all" => 2,
        _ => return None,
    })
}

fn tighten_mode(target: &mut PermissionsSection, want: &str, report: &mut TightenReport) {
    let (Some(want_rank), Some(cur_rank)) = (mode_rank(want), mode_rank(&target.mode)) else {
        report.rejected.push("permissions.mode".to_string());
        return;
    };
    if want_rank > cur_rank {
        target.mode = want.to_string();
        report.applied.push("permissions.mode".to_string());
    } else if want_rank < cur_rank {
        report.rejected.push("permissions.mode".to_string());
    }
}

fn tighten_rank(
    target: &mut String,
    want: &str,
    rank: fn(&str) -> Option<u8>,
    name: &str,
    report: &mut TightenReport,
) {
    let (Some(want_rank), Some(cur_rank)) = (rank(want), rank(target.as_str())) else {
        report.rejected.push(name.to_string());
        return;
    };
    if want_rank < cur_rank {
        *target = want.to_string();
        report.applied.push(name.to_string());
    } else if want_rank > cur_rank {
        report.rejected.push(name.to_string());
    }
}

/// `0` = 不限制（最松）。工作区只能把上限调小或从「不限制」变成有限值。
fn lower_budget(target: &mut u32, want: u32, report: &mut TightenReport) {
    const NAME: &str = "security.delete_budget.max_files_per_run";
    if want == 0 {
        if *target != 0 {
            report.rejected.push(NAME.to_string());
        }
        return;
    }
    if *target == 0 || want < *target {
        *target = want;
        report.applied.push(NAME.to_string());
    }
}

fn tighten_enforcement(target: &mut SecuritySection, want: &str, report: &mut TightenReport) {
    const NAME: &str = "security.delete_budget.enforcement";
    match (want, target.delete_budget.enforcement.as_str()) {
        ("deny", "confirm") => {
            target.delete_budget.enforcement = "deny".to_string();
            report.applied.push(NAME.to_string());
        }
        ("confirm", "deny") => report.rejected.push(NAME.to_string()),
        ("deny", "deny") | ("confirm", "confirm") => {}
        _ => report.rejected.push(NAME.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> WorkspaceConfig {
        toml::from_str(raw).expect("workspace config parses")
    }

    fn base_security() -> SecuritySection {
        AgentConfigFile::default().security
    }

    #[test]
    fn absent_keys_never_loosen_global_settings() {
        // 全局已开启 protect_reads；工作区文件只写了别的东西。
        let mut config = AgentConfigFile::default();
        config.security.protect_reads = true;
        let report = parse("[security]\nauto_edit = false\n").tighten(&mut config);
        assert!(config.security.protect_reads, "未写的键不能把全局 true 冲成 false");
        assert!(report.rejected.is_empty());
    }

    #[test]
    fn gates_can_only_be_enabled() {
        let mut config = AgentConfigFile::default();
        config.security.gates.hard_deny = false;
        parse("[security.gates]\nhard_deny = true\n").tighten(&mut config);
        assert!(config.security.gates.hard_deny, "false → true 是收紧");

        let mut config = AgentConfigFile::default();
        config.security.gates.hard_deny = true;
        let report = parse("[security.gates]\nhard_deny = false\n").tighten(&mut config);
        assert!(config.security.gates.hard_deny, "true → false 是放宽，必须拒绝");
        assert!(report.rejected.contains(&"security.gates.hard_deny".to_string()));
    }

    #[test]
    fn permission_mode_only_escalates() {
        let mut config = AgentConfigFile::default();
        config.permissions.mode = "read_only".into();
        let report = parse("[permissions]\nmode = \"auto\"\n").tighten(&mut config);
        assert_eq!(config.permissions.mode, "read_only");
        assert!(report.rejected.contains(&"permissions.mode".to_string()));

        let mut config = AgentConfigFile::default();
        config.permissions.mode = "auto".into();
        parse("[permissions]\nmode = \"ask\"\n").tighten(&mut config);
        assert_eq!(config.permissions.mode, "ask");
    }

    #[test]
    fn allow_list_can_only_shrink() {
        let mut config = AgentConfigFile::default();
        config.permissions.allow = vec!["tool:a".into(), "tool:b".into()];
        let report = parse("[permissions]\nallow = [\"tool:a\", \"tool:c\"]\n").tighten(&mut config);
        assert_eq!(config.permissions.allow, vec!["tool:a".to_string()]);
        assert!(
            report.rejected.contains(&"permissions.allow".to_string()),
            "新增放行条目是放宽，必须被拒"
        );
    }

    #[test]
    fn deny_and_protected_extra_grow_only() {
        let mut config = AgentConfigFile::default();
        parse(
            "[permissions]\ndeny = [\"shell:rm *\"]\n\
             [security.protected]\nextra = [\"/srv/secret\"]\n",
        )
        .tighten(&mut config);
        assert!(config.permissions.deny.iter().any(|d| d == "shell:rm *"));
        assert!(config
            .security
            .protected
            .extra
            .iter()
            .any(|e| e == "/srv/secret"));
    }

    #[test]
    fn file_scope_only_narrows() {
        let mut config = AgentConfigFile::default();
        config.security.file_scope = "workspace".into();
        let report = parse("[security]\nfile_scope = \"unrestricted\"\n").tighten(&mut config);
        assert_eq!(config.security.file_scope, "workspace");
        assert!(report.rejected.contains(&"security.file_scope".to_string()));

        let mut config = AgentConfigFile::default();
        config.security.file_scope = "workspace".into();
        parse("[security]\nfile_scope = \"read_only\"\n").tighten(&mut config);
        assert_eq!(config.security.file_scope, "read_only");
    }

    #[test]
    fn delete_budget_only_lowers() {
        let mut config = AgentConfigFile::default();
        config.security.delete_budget.max_files_per_run = 20;
        parse("[security.delete_budget]\nmax_files_per_run = 5\n").tighten(&mut config);
        assert_eq!(config.security.delete_budget.max_files_per_run, 5);

        let mut config = AgentConfigFile::default();
        config.security.delete_budget.max_files_per_run = 5;
        let report = parse("[security.delete_budget]\nmax_files_per_run = 0\n").tighten(&mut config);
        assert_eq!(config.security.delete_budget.max_files_per_run, 5, "0 = 不限制，是放宽");
        assert!(!report.rejected.is_empty());
    }

    #[test]
    fn unknown_sections_are_errors_not_silent_noops() {
        assert!(toml::from_str::<WorkspaceConfig>("[model]\nname = \"x\"\n").is_err());
    }

    #[test]
    fn invalid_rule_token_is_dropped_without_losing_the_rest() {
        let mut config = AgentConfigFile::default();
        let report = parse("[permissions]\ndeny = [\"builtin:write_file\", \"shell:rm *\"]\n")
            .tighten(&mut config);
        assert!(
            config.permissions.deny.iter().any(|d| d == "shell:rm *"),
            "合法规则仍要生效"
        );
        assert!(
            !config
                .permissions
                .deny
                .iter()
                .any(|d| d == "builtin:write_file"),
            "缺少 tool:/shell: 前缀的条目会让整条治理链构建失败，必须提前挑掉"
        );
        assert!(report.rejected.contains(&"permissions.deny".to_string()));
    }

    #[test]
    fn base_security_is_usable() {
        assert!(!base_security().file_scope.is_empty());
    }
}
