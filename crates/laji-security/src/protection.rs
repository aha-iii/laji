//! 受保护路径注册表：命中即拒绝，**判定高于 `[permissions].allow`**。
//!
//! 与 macOS TCC 同构：清单由产品侧持有，用户只能**加严**（追加路径），不能解除。
//!
//! 四组内置清单见 [`builtin_groups`]；作用域决定路径如何解析，避免 `.env` 这种
//! 裸名被误当成「某个绝对路径」。

use crate::rules::Glob;

/// 路径作用域。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathScope {
    /// 绝对路径前缀（`C:\Windows`、`/etc`）。
    Absolute,
    /// 家目录下（`~/.ssh`）。
    Home,
    /// 工作区内（`.laji/hooks.toml`、`.git/hooks/`）。
    Workspace,
    /// Laji 数据目录内（`config.toml`、`plugins-registry.json`）。
    AppData,
    /// **文件名** glob（`*.pem`、`.env`、`id_rsa*`），匹配任意目录下的文件名。
    NameGlob,
}

/// 一条受保护条目。
#[derive(Debug, Clone)]
pub struct ProtectedEntry {
    pub scope: PathScope,
    /// 原始写法，直接用于展示。
    pub raw: String,
    /// 归一化后的匹配体（`NameGlob` 为文件名模式，其余为绝对路径前缀）。
    template: String,
}

/// 一组受保护路径（对应 UI 里的一个分组）。
#[derive(Debug, Clone)]
pub struct ProtectedGroup {
    /// 稳定机器可读 id（`system` / `credentials` / `autostart` / `agent_self`）。
    pub id: &'static str,
    /// 展示名。
    pub label: &'static str,
    pub entries: Vec<ProtectedEntry>,
}

/// 一次命中结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtectedHit {
    pub group: &'static str,
    pub rule: String,
}

/// 内置四组清单。`Home` / `AppData` 作用域与平台无关，未命中的作用域在匹配时自然跳过。
pub fn builtin_groups() -> Vec<ProtectedGroup> {
    vec![
        ProtectedGroup {
            id: "system",
            label: "系统目录",
            entries: scoped(
                PathScope::Absolute,
                &[
                    "C:\\Windows",
                    "C:\\Windows\\System32\\config",
                    "C:\\Windows\\System32\\drivers",
                    "C:\\Program Files",
                    "C:\\Program Files (x86)",
                    "C:\\ProgramData",
                    "C:\\Boot",
                    "/usr",
                    "/etc",
                    "/bin",
                    "/sbin",
                    "/boot",
                    "/System",
                    "/Library",
                    "/Library/Keychains",
                    "/var",
                ],
            ),
        },
        ProtectedGroup {
            id: "credentials",
            label: "凭据与密钥",
            entries: scoped(
                PathScope::Home,
                &[
                    "~/.ssh",
                    "~/.aws",
                    "~/.gnupg",
                    "~/.kube",
                    "~/.npmrc",
                    "~/.docker",
                    "~/.config/gh",
                    "~/.git-credentials",
                    "~/.netrc",
                    "~/.pgpass",
                    "~/.my.cnf",
                    "~/.azure",
                    "~/.oci",
                    "~/.terraform.d",
                    "~/.config/gcloud",
                    "~/.config/heroku",
                ],
            )
            .into_iter()
            .chain(scoped(PathScope::AppData, &["gcloud"]))
            .chain(scoped(PathScope::Workspace, &["secrets/"]))
            .chain(scoped(
                PathScope::NameGlob,
                &[
                    ".env",
                    ".env.*",
                    "*.pem",
                    "*.key",
                    "*.p12",
                    "*.pfx",
                    "*.jks",
                    "*.keystore",
                    "*.kdbx",
                    "*.ovpn",
                    "*.mobileprovision",
                    "id_rsa*",
                    "id_ed25519*",
                ],
            ))
            .collect(),
        },
        ProtectedGroup {
            id: "autostart",
            label: "启动项与钩子",
            entries: scoped(PathScope::Workspace, &[".git/hooks/"])
                .into_iter()
                .chain(scoped(
                    PathScope::Absolute,
                    &[
                        "C:\\Windows\\System32\\Tasks",
                        "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp",
                        "/etc/cron.d",
                        "/etc/crontab",
                        "/etc/rc.local",
                        "/etc/init.d",
                        "/etc/systemd/system",
                        "/lib/systemd/system",
                        "/Library/LaunchAgents",
                        "/Library/LaunchDaemons",
                    ],
                ))
                .chain(scoped(
                    PathScope::Home,
                    &[
                        "~/.config/systemd/user",
                        "~/.bashrc",
                        "~/.zshrc",
                        "~/.profile",
                        "~/.config/autostart",
                        "~/Library/LaunchAgents",
                        // 每用户启动目录：`Home` 作用域在 Windows 即 `%USERPROFILE%`。
                        "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup",
                    ],
                ))
                .collect(),
        },
        ProtectedGroup {
            id: "agent_self",
            label: "Agent 自身配置",
            entries: scoped(
                PathScope::Workspace,
                &[
                    ".laji/hooks.toml",
                    ".laji/hooks/",
                    ".laji/rules/",
                    ".laji/plugins/",
                    ".laji/settings.json",
                ],
            )
            .into_iter()
            .chain(scoped(
                PathScope::AppData,
                &["config.toml", "plugins-registry.json", "secrets.bin"],
            ))
            .collect(),
        },
    ]
}

fn scoped(scope: PathScope, raws: &[&str]) -> Vec<ProtectedEntry> {
    raws.iter()
        .map(|raw| ProtectedEntry {
            scope,
            raw: (*raw).to_string(),
            template: template_for(scope, raw),
        })
        .collect()
}

/// 把清单里的原始写法转成**匹配体**。
///
/// `Home` 作用域必须先剥掉 `~` 与首斜杠，否则 `join(home, "~/.ssh")` 会拼出
/// `home/~/​.ssh` 这种永远不可能命中的路径。
fn template_for(scope: PathScope, raw: &str) -> String {
    match scope {
        PathScope::Home => normalize(raw.trim_start_matches('~').trim_start_matches(['/', '\\'])),
        _ => normalize(raw),
    }
}

/// 受保护路径注册表；构建后不可变，可跨线程共享。
#[derive(Debug, Clone)]
pub struct ProtectionRegistry {
    groups: Vec<ProtectedGroup>,
    home: String,
    app_data: String,
}

impl ProtectionRegistry {
    /// 宿主默认构造：家目录取 `HOME`（Unix）/ `USERPROFILE`（Windows），
    /// Laji 数据目录由调用方给出（`laji_core::data_dir()`）。
    pub fn for_host(app_data: impl AsRef<std::path::Path>, extra: &[String]) -> Self {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        let app_data = app_data.as_ref().to_string_lossy().to_string();
        Self::new(home, app_data, extra)
    }

    /// `home` / `app_data` 为空串时，对应作用域整体跳过（不猜路径）。
    pub fn new(home: impl Into<String>, app_data: impl Into<String>, extra: &[String]) -> Self {
        let mut groups = builtin_groups();
        if !extra.is_empty() {
            let entries: Vec<ProtectedEntry> = extra
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| {
                    let scope = if s.starts_with('~') {
                        PathScope::Home
                    } else if s.starts_with('*') || !s.contains(['/', '\\']) {
                        PathScope::NameGlob
                    } else {
                        PathScope::Absolute
                    };
                    ProtectedEntry {
                        scope,
                        raw: s.to_string(),
                        template: template_for(scope, s),
                    }
                })
                .collect();
            if !entries.is_empty() {
                groups.push(ProtectedGroup {
                    id: "user_added",
                    label: "用户追加",
                    entries,
                });
            }
        }
        Self {
            groups,
            home: normalize(home.into().as_str()),
            app_data: normalize(app_data.into().as_str()),
        }
    }

    /// 全部条目（展示用）。
    pub fn groups(&self) -> &[ProtectedGroup] {
        &self.groups
    }

    /// 判定单个目标路径。`workspace_root` 用于解析相对路径。
    pub fn check(&self, target: &str, workspace_root: &str) -> Option<ProtectedHit> {
        self.check_in(target, workspace_root, None)
    }

    /// 只在指定分组内判定（`None` = 全部分组）。
    ///
    /// 用途：`agent_self` 组要跑在更早的优先级上，单独成一个闸门。
    pub fn check_in(
        &self,
        target: &str,
        workspace_root: &str,
        only_groups: Option<&[&str]>,
    ) -> Option<ProtectedHit> {
        let target = target.trim();
        if target.is_empty() {
            return None;
        }
        let file_name = file_name_of(target);
        let normalized = self.absolute(target, workspace_root);
        let is_root = workspace_root.trim().is_empty();

        for group in &self.groups {
            if let Some(only) = only_groups {
                if !only.contains(&group.id) {
                    continue;
                }
            }
            for entry in &group.entries {
                let hit = match entry.scope {
                    PathScope::NameGlob => file_name
                        .as_deref()
                        .is_some_and(|n| Glob::new(&entry.template).matches(n)),
                    PathScope::Home => {
                        self.prefixed(&normalized, &join(&self.home, &entry.template))
                    }
                    PathScope::AppData => {
                        self.prefixed(&normalized, &join(&self.app_data, &entry.template))
                    }
                    // 相对路径且工作区未知时不做判定，避免把 `./a.rs` 误判成受保护。
                    PathScope::Workspace => {
                        !is_root
                            && self.prefixed(&normalized, &join(workspace_root, &entry.template))
                    }
                    PathScope::Absolute => self.prefixed(&normalized, &entry.template),
                };
                if hit {
                    return Some(ProtectedHit {
                        group: group.id,
                        rule: entry.raw.clone(),
                    });
                }
            }
        }
        None
    }

    /// 把 `target` 解析成绝对归一化路径（不做存在性检查）。
    fn absolute(&self, target: &str, workspace_root: &str) -> String {
        let mut s = target.trim().to_string();
        if s.starts_with('~') {
            let rest = s.trim_start_matches('~');
            s = format!("{}{}", self.home, rest);
        }
        let s = normalize(&s);
        if s.starts_with('/') || s.contains(':') {
            return s;
        }
        if workspace_root.trim().is_empty() {
            return s;
        }
        join(workspace_root, &s)
    }

    /// 前缀 / 相等判定，按路径分段（`/etc` 不匹配 `/etcetera`）。
    fn prefixed(&self, target: &str, prefix: &str) -> bool {
        if prefix.is_empty() || prefix == "/" {
            return false;
        }
        let (target, prefix) = (cmp_form(target), cmp_form(prefix));
        if target == prefix {
            return true;
        }
        target
            .strip_prefix(&prefix)
            .is_some_and(|rest| rest.starts_with('/'))
    }
}

fn cmp_form(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_string()
    }
}

fn join(root: &str, rel: &str) -> String {
    let root = normalize(root);
    let rel = normalize(rel);
    if rel.starts_with('/') {
        return rel;
    }
    if root.is_empty() {
        return rel;
    }
    format!("{}/{}", root.trim_end_matches('/'), rel)
}

fn file_name_of(p: &str) -> Option<String> {
    let n = normalize(p);
    let name = n.rsplit('/').next().unwrap_or("").to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

/// 归一化：反斜杠转正斜杠、折叠 `.` / `..`、去掉末尾斜杠。
pub fn normalize(p: &str) -> String {
    let p = p.trim().replace('\\', "/");
    let absolute = p.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in p.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    let body = out.join("/");
    if absolute {
        format!("/{body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reg() -> ProtectionRegistry {
        ProtectionRegistry::new("/home/dev", "/home/dev/.local/share/laji", &[])
    }

    const WS: &str = "/home/dev/proj";

    #[test]
    fn normalize_collapses_and_unifies_separators() {
        assert_eq!(normalize("a\\b\\..\\c"), "a/c");
        assert_eq!(normalize("./a/./b/"), "a/b");
        assert_eq!(normalize("/a/../b"), "/b");
    }

    #[test]
    fn absolute_system_prefix_matches_but_not_lookalike() {
        let r = reg();
        assert_eq!(r.check("/etc/hosts", WS).unwrap().group, "system");
        assert_eq!(r.check("/etc", WS).unwrap().group, "system");
        assert!(r.check("/etcetera/x", WS).is_none());
    }

    #[test]
    fn home_credentials_detected_with_tilde_and_absolute() {
        let r = reg();
        assert_eq!(r.check("~/.ssh/id_rsa", WS).unwrap().group, "credentials");
        assert_eq!(
            r.check("/home/dev/.aws/credentials", WS).unwrap().group,
            "credentials"
        );
    }

    #[test]
    fn relative_path_resolves_against_workspace() {
        let r = reg();
        assert_eq!(r.check(".env", WS).unwrap().group, "credentials");
        assert_eq!(
            r.check(".git/hooks/pre-commit", WS).unwrap().group,
            "autostart"
        );
        assert_eq!(r.check("./secrets/token", WS).unwrap().group, "credentials");
    }

    #[test]
    fn traversal_cannot_escape() {
        let r = reg();
        assert_eq!(
            r.check("src/../../.env", WS).unwrap().group,
            "credentials",
            ".. 折叠后仍应命中"
        );
    }

    #[test]
    fn workspace_scope_skipped_when_workspace_unknown() {
        let r = reg();
        // 工作区相对条目在未知工作区时不做判定（否则会把任意 `./x` 误判）
        assert!(r.check(".laji/hooks.toml", "").is_none());
        assert!(r.check(".git/hooks/pre-commit", "").is_none());
        // 绝对路径与文件名模式不依赖工作区，仍然生效
        assert!(r.check("/etc/hosts", "").is_some());
        assert!(r.check(".env", "").is_some());
    }

    #[test]
    fn agent_self_config_is_protected() {
        let r = reg();
        assert_eq!(r.check(".laji/hooks.toml", WS).unwrap().group, "agent_self");
        assert_eq!(
            r.check("/home/dev/.local/share/laji/config.toml", WS)
                .unwrap()
                .group,
            "agent_self"
        );
    }

    #[test]
    fn name_glob_matches_any_directory() {
        let r = reg();
        assert_eq!(
            r.check("certs/server.pem", WS).unwrap().group,
            "credentials"
        );
        assert_eq!(r.check("id_rsa", WS).unwrap().group, "credentials");
        assert!(r.check("src/main.rs", WS).is_none());
    }

    #[test]
    fn user_extra_paths_are_additive_only() {
        let r = ProtectionRegistry::new(
            "/home/dev",
            "/ad",
            &["/srv/important".to_string(), "*.tfstate".to_string()],
        );
        assert_eq!(
            r.check("/srv/important/db", WS).unwrap().group,
            "user_added"
        );
        assert_eq!(
            r.check("infra/terraform.tfstate", WS).unwrap().group,
            "user_added"
        );
    }

    #[test]
    fn plain_source_file_is_not_protected() {
        let r = reg();
        assert!(r.check("src/lib.rs", WS).is_none());
        assert!(r.check("Cargo.toml", WS).is_none());
    }

    /// 加固后新增的条目：系统凭据库、证书私钥、登录自启、systemd 单元。
    /// 这些是「一旦被改写就等于交出机器」的那一类，必须逐条钉住。
    #[test]
    fn hardened_paths_are_protected() {
        let r = reg();
        for p in [
            "C:\\Windows\\System32\\config\\SAM",
            "C:\\Boot\\BCD",
            "/Library/Keychains/login.keychain-db",
        ] {
            assert_eq!(r.check(p, WS).unwrap().group, "system", "{p}");
        }
        for p in [
            "~/.netrc",
            "~/.pgpass",
            "~/.my.cnf",
            "~/.config/gcloud/credentials.db",
            "~/.terraform.d/credentials.tfrc.json",
            "certs/server.p12",
            "keys/release.pfx",
            "keys/release.jks",
            "vpn/profile.ovpn",
        ] {
            assert_eq!(r.check(p, WS).unwrap().group, "credentials", "{p}");
        }
        for p in [
            "~/.config/autostart/x.desktop",
            "~/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.lnk",
        ] {
            assert_eq!(r.check(p, WS).unwrap().group, "autostart", "{p}");
        }
        // `/etc/systemd/system` 与 `/Library/LaunchAgents` 落在更宽的 `/etc`、`/Library`
        // 前缀里，归因会先命中 `system` 组——只要**确实被拦**即可，不锁分组名。
        for p in [
            "/etc/systemd/system/app.service",
            "/Library/LaunchAgents/x.plist",
        ] {
            assert!(r.check(p, WS).is_some(), "{p}");
        }
    }
}
