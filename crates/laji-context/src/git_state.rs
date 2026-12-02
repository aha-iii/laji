//! 工作区 git 状态摘要：`git status --porcelain` 前 N 行 + `git diff --stat HEAD` 的汇总行。
//!
//! 让模型一开始就知道「哪些文件已被改动」，避免在用户半途改动的文件上做出与工作树
//! 不一致的编辑。非 git 目录或 `git` 不可用时返回 `None`，不报错。

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// 单条 git 命令的最长等待；超时即 kill，摘要省略（网络文件系统 / 巨型仓库保护）。
const GIT_TIMEOUT: Duration = Duration::from_secs(3);
/// `git diff --stat` 最多保留的行数（含末尾汇总行）。
const DIFF_STAT_LINES: usize = 12;

pub fn git_state_section(workspace: &Path, max_status_lines: usize) -> Option<String> {
    if max_status_lines == 0 || !inside_git_repo(workspace) {
        return None;
    }
    let status = run_git(
        workspace,
        &["status", "--porcelain", "--untracked-files=normal"],
    )?;
    let status_lines: Vec<&str> = status.lines().collect();
    let mut s = String::from("# Git working tree\n");
    if status_lines.is_empty() {
        s.push_str("- clean (no uncommitted changes)");
        return Some(s);
    }
    s.push_str(&format!(
        "- {} changed/untracked path(s) (`git status --porcelain`):\n",
        status_lines.len()
    ));
    for line in status_lines.iter().take(max_status_lines) {
        s.push_str(&format!("  {line}\n"));
    }
    if status_lines.len() > max_status_lines {
        s.push_str(&format!(
            "  ... {} more\n",
            status_lines.len() - max_status_lines
        ));
    }
    if let Some(stat) = run_git(workspace, &["diff", "--stat", "HEAD"]) {
        let lines: Vec<&str> = stat.lines().collect();
        if !lines.is_empty() {
            s.push_str("- `git diff --stat HEAD`:\n");
            // 汇总行在最后：行数超限时保留开头若干 + 汇总行。
            if lines.len() > DIFF_STAT_LINES {
                for l in &lines[..DIFF_STAT_LINES - 1] {
                    s.push_str(&format!("  {}\n", l.trim_end()));
                }
                s.push_str(&format!("  ... \n  {}\n", lines[lines.len() - 1].trim()));
            } else {
                for l in &lines {
                    s.push_str(&format!("  {}\n", l.trim_end()));
                }
            }
        }
    }
    Some(s.trim_end().to_string())
}

fn inside_git_repo(workspace: &Path) -> bool {
    let mut dir = workspace.to_path_buf();
    loop {
        if dir.join(".git").exists() {
            return true;
        }
        if !dir.pop() {
            return false;
        }
    }
}

/// 运行 git 并返回 stdout；失败 / 超时 / 非零退出都返回 None。
fn run_git(workspace: &Path, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(workspace)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("GIT_OPTIONAL_LOCKS", "0")
        .spawn()
        .ok()?;
    let deadline = Instant::now() + GIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                break;
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    use std::io::Read;
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_git_dir_yields_none() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(git_state_section(tmp.path(), 10).is_none());
        std::fs::create_dir_all(tmp.path().join(".git")).unwrap();
        assert!(
            git_state_section(tmp.path(), 0).is_none(),
            "0 lines disables the section"
        );
    }

    #[test]
    fn real_repo_reports_untracked_file() {
        // 依赖系统 git；不可用时跳过而不是失败。
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let ok = Command::new("git")
            .args(["init", "-q"])
            .current_dir(tmp.path())
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !ok {
            return;
        }
        std::fs::write(tmp.path().join("new.txt"), "x").unwrap();
        let s = git_state_section(tmp.path(), 10).unwrap();
        assert!(s.contains("?? new.txt"), "{s}");
    }
}
