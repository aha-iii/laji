//! 每个 [`ApprovalMode`] 的权限矩阵 —— prompt 与 policy 的共同来源。
//!
//! prompt 侧（`laji-system-prompt` 的每个 mode 段）用一行
//! `Permissions: write=… execute=… readonly-toolset=…` 声明同一份矩阵。
//! `tests/mode_perm_parity.rs` 断言两者**永远一致** —— 这就是"prompt 自称的权限
//! == policy 实际执行的权限"这条不变量的执行器。

use laji_core::ApprovalMode;

/// 单类工具的处置档位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermLevel {
    Allow,
    Approval,
    Deny,
}

impl PermLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            PermLevel::Allow => "allow",
            PermLevel::Approval => "approval",
            PermLevel::Deny => "deny",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "allow" => Some(PermLevel::Allow),
            "approval" | "ask" => Some(PermLevel::Approval),
            "deny" => Some(PermLevel::Deny),
            _ => None,
        }
    }
}

/// 一个模式对"写 / 执行 / 工具面"的完整声明。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModePerm {
    pub write: PermLevel,
    pub execute: PermLevel,
    /// 非只读工具直接拒绝；等价于 `ApprovalMode::is_read_only_toolset()`。
    pub readonly_toolset: bool,
}

/// 权限矩阵的**唯一**定义。改这里就等于同时改 prompt 与 policy。
pub fn mode_perm(mode: ApprovalMode) -> ModePerm {
    match mode {
        ApprovalMode::Ask => ModePerm {
            write: PermLevel::Approval,
            execute: PermLevel::Approval,
            readonly_toolset: false,
        },
        ApprovalMode::Auto => ModePerm {
            write: PermLevel::Allow,
            execute: PermLevel::Allow,
            readonly_toolset: false,
        },
        ApprovalMode::ReadOnly => ModePerm {
            write: PermLevel::Deny,
            execute: PermLevel::Deny,
            readonly_toolset: true,
        },
        ApprovalMode::Plan => ModePerm {
            write: PermLevel::Deny,
            execute: PermLevel::Deny,
            readonly_toolset: true,
        },
        ApprovalMode::Debug => ModePerm {
            write: PermLevel::Approval,
            execute: PermLevel::Allow,
            readonly_toolset: false,
        },
    }
}

/// prompt mode 段的 `Permissions:` 声明行（人类可读 + 可机读）。
pub fn permissions_line(mode: ApprovalMode) -> String {
    let p = mode_perm(mode);
    format!(
        "Permissions: write={} execute={} readonly-toolset={}",
        p.write.as_str(),
        p.execute.as_str(),
        p.readonly_toolset
    )
}

/// 从 mode 段正文中解析 `Permissions:` 行；缺行返回 `None`。
pub fn parse_permissions_line(text: &str) -> Option<ModePerm> {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("Permissions:") || l.starts_with("- Permissions:"))?;
    let line = line
        .trim_start_matches("- ")
        .trim_start_matches("Permissions:");

    let mut write = None;
    let mut execute = None;
    let mut readonly_toolset = None;
    for tok in line.split_whitespace() {
        let Some((k, v)) = tok.split_once('=') else {
            continue;
        };
        match k {
            "write" => write = PermLevel::parse(v),
            "execute" => execute = PermLevel::parse(v),
            "readonly-toolset" => readonly_toolset = v.parse::<bool>().ok(),
            _ => {}
        }
    }
    Some(ModePerm {
        write: write?,
        execute: execute?,
        readonly_toolset: readonly_toolset?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readonly_toolset_matches_core_helper() {
        for mode in [
            ApprovalMode::Ask,
            ApprovalMode::Auto,
            ApprovalMode::ReadOnly,
            ApprovalMode::Plan,
            ApprovalMode::Debug,
        ] {
            assert_eq!(
                mode_perm(mode).readonly_toolset,
                mode.is_read_only_toolset(),
                "matrix out of sync with ApprovalMode::is_read_only_toolset for {mode:?}"
            );
        }
    }

    #[test]
    fn readonly_toolset_implies_full_deny() {
        for mode in [ApprovalMode::ReadOnly, ApprovalMode::Plan] {
            let p = mode_perm(mode);
            assert_eq!(p.write, PermLevel::Deny);
            assert_eq!(p.execute, PermLevel::Deny);
        }
    }

    #[test]
    fn permissions_line_roundtrip() {
        for mode in [
            ApprovalMode::Ask,
            ApprovalMode::Auto,
            ApprovalMode::ReadOnly,
            ApprovalMode::Plan,
            ApprovalMode::Debug,
        ] {
            let line = permissions_line(mode);
            assert_eq!(parse_permissions_line(&line), Some(mode_perm(mode)));
        }
    }
}
