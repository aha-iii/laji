//! 跨语言契约：桌面端写进 `config.toml` 的文本，daemon 必须解析成**预期的那份策略**。
//!
//! 这里的 TOML 字面量是 `apps/laji-agent/src/shared/security-config.ts::syncSecurityConfig`
//! 的产出拷贝。两边各有一条 golden 断言（TS 侧断言**生成**这段文本，这里断言 daemon 能
//! **消费**它）：任何一侧改了格式，另一侧的红灯会立刻指向对方。缺了这一步，配置写歪只会
//! 表现成「设置页点了没反应」或者更糟——daemon 启动失败。
//!
//! 覆盖点是**最容易被悄悄改坏**的三处：
//! 1. `[permissions]` 的托管键与 `[security]` 段共存，互不遮蔽；
//! 2. `[security.protected].extra` 里的路径与 glob 原样到达策略；
//! 3. 子表（`[security.gates]` 等）被 serde 正确归位到 `SecuritySection`。

use laji_core::{AgentConfigFile, SecuritySection};
use laji_security::config::SecurityPolicy;
use laji_security::domain::Enforcement;

/// 与 `apps/laji-agent/test/security-config.test.ts` 的 golden 逐字一致。
const DESKTOP_CONFIG: &str = r#"[permissions]
# >>> laji-security (managed by Laji Desktop)
network_confirm = true
network_allow_domains = ["github.com"]
allow = ["shell:cargo *", "shell:git status"]
deny = ["shell:npm publish *"]
# <<< laji-security

[runtime.subagent]
sandbox = "linux_bwrap"

[daemon]
audit_log = true

# >>> laji-security:section (managed by Laji Desktop)
[security]
protect_reads = false
file_scope = "workspace"
auto_edit = false
trash_first = true
network_tools = true
mcp_grant = true
trust_mcp_readonly = false
ext_source = "local"
audit_keep_days = 30

[security.gates]
hard_deny = true
self_protect = true
protected_paths = true
supply_chain = true
system_ops = true
egress = true
delete_budget = true

[security.protected]
extra = ["/srv/secret", "*.tfstate"]

[security.delete_budget]
max_files_per_run = 20
enforcement = "confirm"

[security.supply_chain]
net_script = true
pkg_script = true
git_hook = true
cron_task = true
auto_start = true

[security.system_ops]
privilege = true
sys_pkg = true
env_var = true

[security.egress]
outbound_confirm = true
# <<< laji-security:section
"#;

#[test]
fn desktop_written_toml_parses_into_the_expected_policy() {
    let cfg: AgentConfigFile =
        toml::from_str(DESKTOP_CONFIG).expect("desktop-written config must parse");

    // 1. `[permissions]` 未被 `[security]` 段吞掉；`[runtime.subagent]` / `[daemon]` 的托管键
    //    也落在各自的段里（设置页一个页面写四个段，这是最容易串位的地方）。
    //    ⚠️ `sandbox` 属于 `[runtime.subagent]`（`SubagentRuntimeSection`），不是 `[runtime]` 顶层。
    assert!(cfg.permissions.network_confirm);
    assert_eq!(cfg.permissions.network_allow_domains, vec!["github.com"]);
    // 放行 / 拒绝规则就写在同一段里——重复的键会让 daemon **启动失败**，
    // 所以「设置页新增托管键」这件事必须有契约测试守着。
    assert_eq!(
        cfg.permissions.allow,
        vec!["shell:cargo *", "shell:git status"]
    );
    assert_eq!(cfg.permissions.deny, vec!["shell:npm publish *"]);
    assert_eq!(cfg.runtime.subagent.sandbox, "linux_bwrap");
    assert!(cfg.daemon.audit_log);

    // 2. 子表归位正确。
    let section: &SecuritySection = &cfg.security;
    assert_eq!(section.protected.extra, vec!["/srv/secret", "*.tfstate"]);
    assert_eq!(section.delete_budget.max_files_per_run, 20);
    assert_eq!(section.delete_budget.enforcement, "confirm");
    assert_eq!(section.egress.outbound_confirm, true);

    // 3. 解析成运行时策略后语义不变。
    let policy = SecurityPolicy::from_section(section).expect("policy must validate");
    assert_eq!(
        policy.delete_budget.enforcement,
        Enforcement::Confirm,
        "enforcement 字符串 → 枚举的映射必须保持"
    );
    assert!(policy.gates.hard_deny && policy.gates.self_protect && policy.gates.protected_paths);
    assert!(policy.supply_chain.any_enabled());
    assert!(policy.system_ops.any_enabled());
    assert!(policy.egress.outbound_confirm);
    assert!(!policy.protect_reads);
    assert_eq!(policy.protected_extra, vec!["/srv/secret", "*.tfstate"]);

    // 4. 新增的裸开关与枚举同样要原样到达策略——字符串 → 枚举这一步一旦漂移，
    //    用户看到的是「设置了没反应」，而不是解析错误。
    assert_eq!(policy.file_scope, laji_security::FileScope::Workspace);
    assert_eq!(policy.ext_source, laji_security::ExtSource::Local);
    assert!(!policy.auto_edit);
    assert!(policy.trash_first);
    assert!(policy.network_tools);
    assert!(policy.mcp_grant);
    assert!(!policy.trust_mcp_readonly);
    assert_eq!(policy.audit_keep_days, 30);
}

/// 非法枚举值必须报错，不能静默落回默认——那等于悄悄放宽或收紧用户的设置。
#[test]
fn invalid_enum_values_are_rejected() {
    for text in [
        "[security]\nfile_scope = \"everywhere\"\n",
        "[security]\next_source = \"remote\"\n",
        "[security]\ndelete_budget = { enforcement = \"maybe\" }\n",
    ] {
        let cfg: AgentConfigFile = toml::from_str(text).expect("syntax is valid");
        assert!(
            SecurityPolicy::from_section(&cfg.security).is_err(),
            "{text:?} should not validate"
        );
    }
}

/// 反过来：即使 Desktop 没写过任何东西，缺省段也必须能被解析（老用户升级路径）。
#[test]
fn empty_config_falls_back_to_restrictive_defaults() {
    let cfg: AgentConfigFile = toml::from_str("").expect("empty config parses");
    let policy = SecurityPolicy::from_section(&cfg.security).expect("defaults validate");
    assert_eq!(policy, SecurityPolicy::default());
}

/// Desktop 只写 `confirm` / `deny`；`allow` 是给手改配置的人留的（等于只计数不拦截）。
#[test]
fn enforcement_values_round_trip() {
    for (raw, want) in [
        ("confirm", Enforcement::Confirm),
        ("deny", Enforcement::Deny),
        ("allow", Enforcement::Allow),
    ] {
        let text =
            format!("[security.delete_budget]\nmax_files_per_run = 5\nenforcement = \"{raw}\"\n");
        let cfg: AgentConfigFile = toml::from_str(&text).unwrap();
        let policy = SecurityPolicy::from_section(&cfg.security).unwrap();
        assert_eq!(policy.delete_budget.enforcement, want, "{raw}");
    }
}
