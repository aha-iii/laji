//! L0 环境信息：workspace 根、git 分支、顶层目录快照。
//!
//! 快照只列**顶层**条目（尊重 .gitignore），目的是让模型知道项目形状而不必先
//! `list_dir`；深层结构按需用工具探索。

use std::path::Path;

use ignore::WalkBuilder;

const ALWAYS_SKIP: &[&str] = &[".git", "node_modules", "target"];

/// `minimal`：竞品对齐的薄环境块（仅 workspace + branch，无 OS / 目录列表）。
pub fn environment_section(workspace: &Path, max_entries: usize, minimal: bool) -> String {
    if minimal {
        let mut s = format!("# Environment\n- Workspace: `{}`", workspace.display());
        if let Some(branch) = git_branch(workspace) {
            s.push_str(&format!("\n- Branch: `{branch}`"));
        }
        return s;
    }
    let mut s = format!("# Environment\n- Workspace root: `{}`", workspace.display());
    if let Some(branch) = git_branch(workspace) {
        s.push_str(&format!("\n- Git branch: `{branch}`"));
    }
    s.push_str(&format!("\n- OS: {}", std::env::consts::OS));
    let entries = top_level_entries(workspace, max_entries);
    if !entries.is_empty() {
        s.push_str("\n- Top-level entries:\n");
        for e in entries {
            s.push_str(&format!("  - {e}\n"));
        }
    }
    s.trim_end().to_string()
}

/// 读 `.git/HEAD`；detached 时返回短 SHA。不调用 git 二进制，避免依赖与延迟。
pub fn git_branch(workspace: &Path) -> Option<String> {
    let mut dir = workspace.to_path_buf();
    loop {
        let head = dir.join(".git").join("HEAD");
        if head.is_file() {
            let content = std::fs::read_to_string(head).ok()?;
            let content = content.trim();
            return Some(match content.strip_prefix("ref: refs/heads/") {
                Some(b) => b.to_string(),
                None => content.chars().take(12).collect(),
            });
        }
        if !dir.pop() {
            return None;
        }
    }
}

pub fn top_level_entries(workspace: &Path, max_entries: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let walk = WalkBuilder::new(workspace)
        .max_depth(Some(1))
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .filter_entry(|e| {
            e.file_name()
                .to_str()
                .map(|n| !ALWAYS_SKIP.contains(&n))
                .unwrap_or(true)
        })
        .build();
    let mut truncated = false;
    for entry in walk.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if out.len() >= max_entries {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        out.push(if is_dir { format!("{name}/") } else { name });
    }
    out.sort();
    if truncated {
        out.push(format!("... (more than {max_entries} entries)"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_lists_dirs_with_slash_and_reads_branch() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".git")).unwrap();
        std::fs::write(tmp.path().join(".git/HEAD"), "ref: refs/heads/feat/x\n").unwrap();
        std::fs::create_dir(tmp.path().join("src")).unwrap();
        std::fs::write(tmp.path().join("Cargo.toml"), "").unwrap();
        let entries = top_level_entries(tmp.path(), 50);
        assert!(entries.contains(&"src/".to_string()));
        assert!(entries.contains(&"Cargo.toml".to_string()));
        assert!(!entries.iter().any(|e| e.starts_with(".git")));
        assert_eq!(git_branch(tmp.path()).unwrap(), "feat/x");
    }
}
