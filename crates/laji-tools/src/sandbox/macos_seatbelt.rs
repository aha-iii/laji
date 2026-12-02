//! macOS Seatbelt adapter：`sandbox-exec -p <profile>`。
//!
//! profile 生成是**纯字符串函数**，因此逻辑可在任何平台单测，不必等 macOS 机器。
//! `sandbox-exec` 虽被 Apple 标记为弃用，但仍是当前 agent 生态在 macOS 上的通用做法
//! （Codex 亦走同一机制）。
//!
//! profile 口径：默认拒绝一切写，只放行工作区与两个系统临时目录（编译缓存的事实位置）；
//! 读放行全部——与各家一致的「读宽写严」。

use std::path::Path;

use laji_core::{IsolationKind, SandboxCapability, SandboxDecision, SandboxMode};

use super::SandboxAdapter;

pub struct MacosSeatbeltAdapter;

impl SandboxAdapter for MacosSeatbeltAdapter {
    fn id(&self) -> &'static str {
        "macos_seatbelt"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::MacosSeatbelt
    }

    /// 仅 macOS 可用；其他平台声明不可用，由 registry 降级为「无隔离」。
    fn available(&self, _docker_container: Option<&str>) -> bool {
        cfg!(target_os = "macos")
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
    let ws = seatbelt_escape(&workspace.to_string_lossy());
    format!(
        "(version 1)\n\
         (deny default)\n\
         (allow process-exec*)\n\
         (allow process-fork)\n\
         (allow sysctl-read)\n\
         (allow file-read*)\n\
         (allow file-write*\n\
         \x20 (subpath \"{ws}\")\n\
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
