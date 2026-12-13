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

    fn decide(
        &self,
        workspace: &Path,
        _docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        SandboxDecision {
            seatbelt_profile: Some(profile(workspace, extra_writable)),
            extra_writable: extra_writable.to_vec(),
            capability: self.capability(),
            ..Default::default()
        }
    }
}

/// 生成 Seatbelt profile 文本。
///
/// `/private/tmp` 与 `/private/var/folders` 是 macOS 上临时文件与编译缓存的真实落点，
/// 不放行会让 `cargo` / `npm` 之类直接失败——那种失败会被用户当成 harness 的 bug。
pub fn profile(workspace: &Path, extra_writable: &[std::path::PathBuf]) -> String {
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
    // 用户声明的额外可写目录：排在系统临时目录之前，便于阅读。
    for p in extra_writable {
        let escaped = seatbelt_escape(&p.to_string_lossy());
        extra_ws.push_str(&format!("\n  (subpath \"{escaped}\")"));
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

/// 只读档（`SandboxPolicy::ReadOnly`）的 profile：**任何路径都不给写权限**。
///
/// 工作区档的 [`profile`] 刻意放行工作区与系统临时目录；只读档若沿用同一份，
/// 执行层就只剩策略层一道防线——任何绕过策略层的入口都能落盘。这里去掉全部
/// 路径写规则，只留子进程必需的设备写（stdout/stderr 重定向到 `/dev/null` 等）。
pub fn read_only_profile() -> String {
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
     (allow network*)\n"
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_denies_by_default_and_allows_workspace_write() {
        let p = profile(Path::new("/Users/dev/proj"), &[]);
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
        let p = profile(Path::new("/tmp/we\"ird"), &[]);
        assert!(p.contains(r#""/tmp/we\"ird""#), "{p}");
        assert!(!p.contains("/tmp/we\"ird"), "未转义：{p}");
    }

    #[test]
    fn read_only_profile_forbids_every_path_write() {
        let p = read_only_profile();
        assert!(p.starts_with("(version 1)\n(deny default)"), "{p}");
        assert!(!p.contains("(allow file-write*"), "只读档不得放行路径写：{p}");
        assert!(p.contains("(literal \"/dev/null\")"), "必须保留设备写：{p}");
        assert!(p.contains("(allow file-read*)"), "读的口径不受影响：{p}");
    }

    /// 工作区档文本必须逐字节稳定：只读档是新增分支，不能顺带改动它。
    #[test]
    fn workspace_profile_text_is_stable() {
        let p = profile(Path::new("/Users/dev/proj"), &[]);
        let expected = "(version 1)\n\
(deny default)\n\
(allow process-exec*)\n\
(allow process-fork)\n\
(allow process-info* (target same-sandbox))\n\
(allow signal (target same-sandbox))\n\
(allow sysctl-read)\n\
(allow mach-lookup)\n\
(allow file-read*)\n\
(allow file-write-data\n\
\x20\x20(literal \"/dev/null\")\n\
\x20\x20(literal \"/dev/zero\")\n\
\x20\x20(literal \"/dev/dtracehelper\")\n\
\x20\x20(literal \"/dev/tty\"))\n\
(allow file-write*\n\
\x20\x20(subpath \"/Users/dev/proj\")\n\
\x20\x20(subpath \"/private/tmp\")\n\
\x20\x20(subpath \"/private/var/folders\"))\n\
(allow network*)\n";
        assert_eq!(p, expected);
    }

    /// 内核行为验证：普通终端里跑
    /// `cargo test -p laji-tools --lib read_only_profile_denies_write_at_kernel -- --ignored`。
    /// 默认跳过，因为嵌套 `sandbox-exec` 在已有沙箱的会话里会被内核直接拒绝（exit 71）。
    ///
    /// 用临时目录而不是工作区：`/private/var/folders` 在工作区档里是可写的，只读档下
    /// 写不了才证明是「所有路径都不给写」，而不只是换了几个 subpath。
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "需要非沙箱宿主终端：嵌套 sandbox-exec 会被内核拒绝"]
    fn read_only_profile_denies_write_at_kernel() {
        let dir = std::env::temp_dir().join(format!("laji-ro-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let readable = dir.join("readable.txt");
        std::fs::write(&readable, b"ok").unwrap();
        let blocked = dir.join("blocked.txt");

        let run = |cmd: String| {
            std::process::Command::new("/usr/bin/sandbox-exec")
                .arg("-p")
                .arg(read_only_profile())
                .arg("/bin/sh")
                .arg("-c")
                .arg(cmd)
                .output()
                .unwrap()
        };

        let write = run(format!("printf x > '{}'", blocked.display()));
        assert!(!write.status.success(), "只读档必须挡下写入：{write:?}");
        assert!(!blocked.exists(), "写入不得落盘");

        let read = run(format!("cat '{}'", readable.display()));
        assert!(read.status.success(), "读口径不应受影响：{read:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
