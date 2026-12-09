//! macOS Seatbelt adapter：`sandbox-exec -p <profile>`。
//!
//! profile 生成是**纯字符串函数**，因此逻辑可在任何平台单测，不必等 macOS 机器。
//! `sandbox-exec` 虽被 Apple 标记为弃用，但仍是当前 agent 生态在 macOS 上的通用做法
//! （Codex 亦走同一机制）。
//!
//! profile 口径：默认拒绝一切写，只放行工作区与两个系统临时目录（编译缓存的事实位置）；
//! 读放行全部——与各家一致的「读宽写严」。

use std::path::Path;
#[cfg(target_os = "macos")]
use std::sync::OnceLock;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

use super::SandboxAdapter;

pub struct MacosSeatbeltAdapter;

#[cfg(target_os = "macos")]
fn seatbelt_probe_ok() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        std::process::Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg("(version 1)(allow default)")
            .arg("/usr/bin/true")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    })
}

impl SandboxAdapter for MacosSeatbeltAdapter {
    fn id(&self) -> &'static str {
        "macos_seatbelt"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::MacosSeatbelt
    }

    /// 仅 macOS 且本机确实允许 `sandbox-exec` 生效时可用；嵌套沙箱或非 macOS
    /// 诚实返回 `false`，由 registry 降级为「无隔离」，保证 `ShellScopeGate` 不被误关。
    fn available(&self, _docker_container: Option<&str>) -> bool {
        #[cfg(target_os = "macos")]
        {
            seatbelt_probe_ok()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    fn capability(&self) -> SandboxCapability {
        SandboxCapability::of(IsolationKind::MacosSeatbelt)
    }

    fn decide(&self, workspace: &Path, _docker_container: Option<&str>) -> SandboxDecision {
        SandboxDecision {
            seatbelt_profile: Some(profile(workspace)),
            capability: self.capability(),
            ..Default::default()
        }
    }
}

/// 生成 Seatbelt profile 文本。
///
/// `/private/tmp` 与 `/private/var/folders` 是 macOS 上临时文件与编译缓存的真实落点，
/// 不放行会让 `cargo` / `npm` 之类直接失败——那种失败会被用户当成 harness 的 bug。
pub fn profile(workspace: &Path) -> String {
    let raw = workspace.to_string_lossy();
    let ws = seatbelt_escape(&raw);
    let mut extra_ws = String::new();
    if let Ok(canon) = workspace.canonicalize() {
        let canon_str = canon.to_string_lossy();
        if canon_str != raw {
            let escaped = seatbelt_escape(&canon_str);
            extra_ws = format!("\n  (subpath \"{escaped}\")");
        }
    }
    format!(
        "(version 1)\n\
         (deny default)\n\
         (allow process-exec*)\n\
         (allow process-fork)\n\
         (allow process-info* (target same-sandbox))\n\
         (allow signal (target same-sandbox))\n\
         (allow sysctl-read)\n\
         (allow mach-lookup)\n\
         (allow file-read*)\n\
         (allow file-write-data\n\
         \x20 (literal \"/dev/null\")\n\
         \x20 (literal \"/dev/zero\")\n\
         \x20 (literal \"/dev/dtracehelper\")\n\
         \x20 (literal \"/dev/tty\"))\n\
         (allow file-write*\n\
         \x20 (subpath \"{ws}\"){extra_ws}\n\
         \x20 (subpath \"/private/tmp\")\n\
         \x20 (subpath \"/private/var/folders\"))\n\
         (allow network*)\n"
    )
}

/// profile 字符串字面量转义。
///
/// 工作区路径来自用户，含 `"` 时未转义就能改写 profile 语义（越界注入），
/// 因此这里必须转义，不能靠「路径看起来不可能有引号」。
fn seatbelt_escape(path: &str) -> String {
    path.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_denies_by_default_and_allows_workspace_write() {
        let p = profile(Path::new("/Users/dev/proj"));
        assert!(p.starts_with("(version 1)\n(deny default)"), "{p}");
        assert!(
            p.contains("(allow file-write*\n  (subpath \"/Users/dev/proj\")"),
            "{p}"
        );
        assert!(p.contains("(subpath \"/private/tmp\")"), "{p}");
        // 读宽：与各家一致的取舍。
        assert!(p.contains("(allow file-read*)"), "{p}");
    }

    #[test]
    fn profile_escapes_quotes_in_workspace_path() {
        let p = profile(Path::new("/tmp/we\"ird"));
        assert!(p.contains(r#""/tmp/we\"ird""#), "{p}");
        assert!(!p.contains("/tmp/we\"ird"), "未转义：{p}");
    }
}
