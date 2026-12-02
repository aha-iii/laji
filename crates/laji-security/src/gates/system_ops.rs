//! 闸门：系统级操作。
//!
//! 这三类改的是**整台机器**而不是当前项目，几乎不会出现在「改这个项目的代码」里。
//! 默认按「逐次确认」处理；把它们调成 `deny` 也不会误伤正常开发流。

use crate::cmd::{segments, Segment};
use crate::config::SystemOpsPolicy;
use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::Gate;

const GATE: &str = "system_ops";

pub struct SystemOpsGate {
    enabled: bool,
    policy: SystemOpsPolicy,
}

impl SystemOpsGate {
    pub fn new(enabled: bool, policy: SystemOpsPolicy) -> Self {
        Self { enabled, policy }
    }
}

impl Gate for SystemOpsGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        40
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled || !self.policy.any_enabled() {
            return None;
        }
        let command = req.command()?;
        let segs = segments(&command);

        if self.policy.privilege {
            if let Some(rule) = privilege_hit(&segs) {
                return Some(confirm(rule, "提权后沙箱与路径保护都会失效"));
            }
        }
        if self.policy.sys_pkg {
            if let Some(rule) = sys_pkg_hit(&segs) {
                return Some(confirm(rule, "这会改动整台机器的软件，不是当前项目"));
            }
        }
        if self.policy.env_var {
            if let Some(rule) = env_var_hit(&segs) {
                return Some(confirm(
                    rule,
                    "改系统环境变量会影响机器上以后启动的每个程序",
                ));
            }
        }
        None
    }
}

fn confirm(rule: String, detail: &str) -> Finding {
    Finding::confirm(GATE, RiskLevel::High, rule, detail)
}

fn sub(seg: &Segment) -> Option<String> {
    seg.argv
        .iter()
        .skip(1)
        .find(|a| !a.starts_with('-'))
        .map(|a| a.to_ascii_lowercase())
}

/// 提权。`sudo` / `doas` / `runas` 本体已在硬拒层拦下，这里兜住其余形态。
fn privilege_hit(segs: &[Segment]) -> Option<String> {
    for seg in segs {
        let joined = seg.text.to_ascii_lowercase();
        if joined.contains("-verb runas") {
            return Some(seg.text.clone());
        }
        if joined.contains("start-process") && joined.contains("runas") {
            return Some(seg.text.clone());
        }
        if seg.head_in(&["gsudo", "pkexec"]) {
            return Some(seg.text.clone());
        }
    }
    None
}

fn sys_pkg_hit(segs: &[Segment]) -> Option<String> {
    const HEADS: &[&str] = &[
        "apt",
        "apt-get",
        "aptitude",
        "dnf",
        "yum",
        "pacman",
        "zypper",
        "apk",
        "snap",
        "brew",
        "choco",
        "chocolatey",
        "winget",
        "port",
        "nix",
        "nix-env",
    ];
    const SUBS: &[&str] = &[
        "install",
        "remove",
        "uninstall",
        "purge",
        "upgrade",
        "dist-upgrade",
        "autoremove",
        "add",
        "erase",
    ];
    for seg in segs {
        if !seg.head_in(HEADS) {
            continue;
        }
        let Some(s) = sub(seg) else { continue };
        if SUBS.contains(&s.as_str()) {
            return Some(seg.text.clone());
        }
    }
    None
}

fn env_var_hit(segs: &[Segment]) -> Option<String> {
    for seg in segs {
        let joined = seg.text.to_ascii_lowercase();
        if seg.head_in(&["setx"]) {
            return Some(seg.text.clone());
        }
        if joined.contains("setenvironmentvariable") {
            return Some(seg.text.clone());
        }
        if seg.head_in(&["reg"]) && joined.contains("environment") {
            return Some(seg.text.clone());
        }
    }
    None
}
