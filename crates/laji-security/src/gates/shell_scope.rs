//! 闸门：shell 的工作区文件边界。
//!
//! 内置文件工具的越界由 `laji_core::resolve_in_workspace` 在**解析期**拒掉，但
//! `run_terminal` 拿的是命令文本、没有路径参数，那层校验根本不会跑。本闸门是它的
//! 对位实现，分两级：
//!
//! 1. **已检出的越界写 / 删**：命令文本里能明确识别的写、删目标落在工作区之外 → 逐次确认。
//!    读路径不在此列：执行层对读是全局放开的，把 `ls /tmp` 判成越界只会弹一张批准了
//!    也改变不了任何事的卡；
//! 2. **判不出的写入**（fail-closed）：命令确实在写东西（写 / 删动词抽出了目标，或
//!    `cd` 到工作区之外），但目标是变量拼接之类无法静态判定 → 同样逐次确认。
//!
//! 第 2 条是刻意的方向选择。只做第 1 条时，「识别不出 → 返回空集 → 放行」等于把
//! 识别能力的边界当成了安全边界：`New-Item -Path $X\setup.exe` 会直接落地。
//!
//! 打扰用 `[security].shell_allowlist` 抵消：**单条简单语句**且首词命中白名单时豁免
//! 第 2 条。白名单**不**豁免第 1 条——已检出的越界不看白名单。
//!
//! 生效条件：`[security.gates].shell_scope = true`（默认）且本次 Run 的沙箱档位为
//! `WorkspaceScoped`（默认档）。整体放开：关掉该开关，或把沙箱设为 `unrestricted`。
//!
//! 执行层已有文件系统隔离时（[`SecurityRequest::sandbox_fs_isolated`]）第 2 条不再
//! 触发：内核已经在挡，再问一次只是噪音。第 1 条仍然保留——它是内核之外的审计线索，
//! 也是隔离平台差异的兜底。

use laji_core::path_escapes_workspace;
use laji_core::{SandboxPolicy, ToolKind};

use crate::cmd;
use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::{touched_paths, Gate, Touch};

const GATE: &str = "shell_scope";

pub struct ShellScopeGate {
    enabled: bool,
    /// 首词白名单；只抵消「判不出」的打扰。
    allowlist: Vec<String>,
}

impl ShellScopeGate {
    pub fn new(enabled: bool, allowlist: Vec<String>) -> Self {
        Self { enabled, allowlist }
    }
}

/// 路径是否落所有写根之外：主工作区 + 用户显式切成「读写」的会话目录。
///
/// 只读引用目录不在此列——它本来就只让读，写入应当判成越界。
///
/// 写根直接读登记表，不往安全域的结构里再塞一层参数——闸门本来就以工作区根为锚，
/// 而写根本质上是「同一个用户在同一会话里显式授权的第二根」。登记表由桌面端在用户
/// 操作时写，模型无法自己扩张。
fn escapes_all_roots(path: &str, workspace_root: &str) -> bool {
    if !path_escapes_workspace(path, workspace_root) {
        return false;
    }
    let roots = laji_core::declared_write_roots(std::path::Path::new(workspace_root));
    !roots.iter().any(|root| {
        let root = root.to_string_lossy();
        !path_escapes_workspace(path, &root)
    })
}

impl Gate for ShellScopeGate {
    fn id(&self) -> &'static str {
        GATE
    }

    /// 跑在 [`super::protected_path`] 之后：受保护路径是硬拒，这里只要求确认。
    fn priority(&self) -> u8 {
        30
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled || req.kind != ToolKind::Execute {
            return None;
        }
        if req.sandbox_policy.effective() != SandboxPolicy::WorkspaceScoped {
            return None;
        }
        // 1. 已检出的越界写 / 删。读一律跳过：读不是边界。
        for (path, touch) in touched_paths(req) {
            if matches!(touch, Touch::Read) {
                continue;
            }
            if escapes_all_roots(&path, req.workspace_root) {
                return Some(Finding::confirm(
                    GATE,
                    RiskLevel::Medium,
                    "outside_workspace",
                    format!("shell 命令触及工作区外路径 {path}"),
                ));
            }
        }
        // 2. fail-closed：执行层没在挡，且命令在写但目标判不出来。
        if req.sandbox_fs_isolated {
            return None;
        }
        let command = req.command()?;
        if cmd::allowlisted(&command, &self.allowlist) {
            return None;
        }
        if cmd::undetermined_write_target(&command) {
            return Some(Finding::confirm(
                GATE,
                RiskLevel::Medium,
                "undetermined_write_target",
                "命令在写入，但目标路径含变量拼接、无法静态判定是否落在工作区内".to_string(),
            ));
        }
        if cmd::changes_dir_away(&command) {
            return Some(Finding::confirm(
                GATE,
                RiskLevel::Medium,
                "dir_change",
                "命令切换到了工作区之外的目录，后续相对路径无法确认落在工作区内".to_string(),
            ));
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ApprovalMode;

    fn request<'a>(args: &'a str, fs_isolated: bool) -> SecurityRequest<'a> {
        SecurityRequest {
            run_id: "run_test",
            tool_name: "builtin:run_terminal",
            kind: ToolKind::Execute,
            arguments_json: args,
            workspace_root: "/ws",
            mode: ApprovalMode::Auto,
            sandbox_policy: SandboxPolicy::WorkspaceScoped,
            sandbox_fs_isolated: fs_isolated,
        }
    }

    fn gate() -> ShellScopeGate {
        ShellScopeGate::new(true, laji_core::default_shell_allowlist())
    }

    fn cmd_json(command: &str) -> String {
        serde_json::json!({ "command": command }).to_string()
    }

    #[test]
    fn reads_outside_workspace_are_silent() {
        // 读目标曾被当成越界写：`ls /tmp`、`ls -l /bin/ps`、`ls ahadata` 都弹
        // 「shell 命令触及工作区外路径」，而批准对读没有任何作用。
        for command in ["ls /tmp", "ls -l /bin/ps", "cat /etc/hosts", "grep x /tmp/a"] {
            let args = cmd_json(command);
            assert!(
                gate().evaluate(&request(&args, false)).is_none(),
                "{command} 不应命中闸门"
            );
        }
        // 同一路径的写入仍然要确认。
        let write = cmd_json("printf x > /tmp/probe");
        assert_eq!(
            gate().evaluate(&request(&write, false)).expect("写入应命中").rule,
            "outside_workspace"
        );
    }

    #[test]
    fn explicit_escape_is_confirmed_even_with_isolation() {
        // 已检出的越界不受执行层隔离影响：它是审计线索，也是隔离缺失时的兜底。
        let args = cmd_json("Set-Content -Path /etc/hosts -Value x");
        let hit = gate().evaluate(&request(&args, true)).expect("命中");
        assert_eq!(hit.rule, "outside_workspace");
    }

    #[test]
    fn variable_target_is_confirmed_only_without_kernel_isolation() {
        let args = cmd_json("Set-Content -Path \"$DEST/payload\" -Value x");
        // 无内核隔离 → fail-closed。
        let hit = gate()
            .evaluate(&request(&args, false))
            .expect("fail-closed 命中");
        assert_eq!(hit.rule, "undetermined_write_target");
        // 有内核隔离 → 不打扰。
        assert!(gate().evaluate(&request(&args, true)).is_none());
    }

    #[test]
    fn device_redirects_are_silent() {
        // 空设备不是落点：既不是「越界写」，也不是「判不出」，两类打扰都应消失。
        let ps = cmd_json(
            "node .laji/scratch/x.mjs 75b27ef1 > $null 2>&1; (Get-Item .laji/scratch/x.txt).Length",
        );
        assert!(gate().evaluate(&request(&ps, false)).is_none());
        // `cargo build > /dev/null` 曾因 /dev/null 是绝对路径而被判「触及工作区外」。
        let posix = cmd_json("cargo build > /dev/null 2>&1");
        assert!(gate().evaluate(&request(&posix, false)).is_none());
        // 分号紧贴的空设备（`2>$null > $null;`）：分隔符曾粘在重定向目标词尾，
        // 空设备判定因此失效，这条命令照旧弹「判不出」。
        let joined = cmd_json(
            "node .laji/scratch/20260213-memory-revoke-1.mjs --show-kept 2>$null > $null; (Get-Item .laji/scratch/20260213-memory-revoke-1.report.txt).Length",
        );
        assert!(gate().evaluate(&request(&joined, false)).is_none());
    }

    #[test]
    fn dir_change_away_is_confirmed() {
        let args = cmd_json("cd .. && cargo build");
        let hit = gate().evaluate(&request(&args, false)).expect("命中");
        assert_eq!(hit.rule, "dir_change");
        // 工作区内的相对子目录不打扰。
        let inside = cmd_json("cd src && cargo build");
        assert!(gate().evaluate(&request(&inside, false)).is_none());
    }

    #[test]
    fn allowlist_silences_undetermined_but_not_explicit_escape() {
        // 白名单让「判不出」不再打扰。
        let benign = cmd_json("cargo build --release");
        assert!(gate().evaluate(&request(&benign, false)).is_none());
        // 但显式越界不看白名单。
        let escape = cmd_json("git status");
        assert!(gate().evaluate(&request(&escape, false)).is_none());
        let real = cmd_json("New-Item -Path \"D:\\outside\\x\" -ItemType Directory");
        assert!(gate().evaluate(&request(&real, false)).is_some());
    }

    /// 场景：默认档下往家目录写。`~` 不是工作区，即使内核隔离在挡也要留审计线索。
    #[test]
    fn home_dir_write_is_confirmed_even_with_isolation() {
        let args = cmd_json("echo x > ~/laji-sandbox-probe.txt");
        let hit = gate().evaluate(&request(&args, true)).expect("命中");
        assert_eq!(hit.rule, "outside_workspace");
    }

    /// 场景：变量拼接的写目标（POSIX 重定向形态）。判不出落点 → 无内核隔离时
    /// fail-closed，有内核隔离时不再打扰。
    #[test]
    fn posix_variable_redirect_is_fail_closed_without_isolation() {
        let args = cmd_json("X=~/a; echo x > $X");
        let hit = gate()
            .evaluate(&request(&args, false))
            .expect("fail-closed 命中");
        assert_eq!(hit.rule, "undetermined_write_target");
        assert!(gate().evaluate(&request(&args, true)).is_none());
    }

    /// 场景：完全权限档。闸门整体让路，连已检出的越界也不问——这是用户显式选择。
    #[test]
    fn unrestricted_policy_disables_gate() {
        let args = cmd_json("echo x > ~/laji-sandbox-probe.txt");
        let mut r = request(&args, false);
        r.sandbox_policy = SandboxPolicy::Unrestricted;
        assert!(gate().evaluate(&r).is_none());
    }

    #[test]
    fn relative_paths_inside_workspace_stay_silent() {
        let args = cmd_json("New-Item -Path ./build/out -ItemType Directory");
        assert!(gate().evaluate(&request(&args, false)).is_none());
    }
}
