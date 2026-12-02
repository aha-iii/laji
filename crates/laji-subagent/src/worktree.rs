//! Git worktree 隔离：为子 agent 创建独立 checkout。

use std::path::{Path, PathBuf};
use std::process::Command;

use laji_core::AgentError;

/// 在 `repo_root` 下创建 detached worktree，目录 `{worktree_root}/{child_id}`。
pub fn create(
    repo_root: &Path,
    worktree_root: &Path,
    child_id: &str,
) -> Result<PathBuf, AgentError> {
    if !is_git_repo(repo_root) {
        return Err(AgentError::Tool(
            "isolation=worktree requires a git repository workspace".into(),
        ));
    }
    std::fs::create_dir_all(worktree_root)
        .map_err(|e| AgentError::Tool(format!("worktree dir: {e}")))?;
    let dest = worktree_root.join(child_id);
    if dest.exists() {
        return Err(AgentError::Tool(format!(
            "worktree path already exists: {}",
            dest.display()
        )));
    }
    let status = Command::new("git")
        .current_dir(repo_root)
        .args(["worktree", "add", "--detach"])
        .arg(&dest)
        .arg("HEAD")
        .status()
        .map_err(|e| AgentError::Tool(format!("git worktree add failed to spawn: {e}")))?;
    if !status.success() {
        return Err(AgentError::Tool(
            "git worktree add failed (is git installed and repo clean?)".into(),
        ));
    }
    Ok(dest)
}

/// 移除 worktree；失败只记日志语义由调用方决定（尽力清理）。
pub fn remove(repo_root: &Path, worktree_path: &Path) -> Result<(), AgentError> {
    if !worktree_path.exists() {
        return Ok(());
    }
    let status = Command::new("git")
        .current_dir(repo_root)
        .args(["worktree", "remove", "--force"])
        .arg(worktree_path)
        .status()
        .map_err(|e| AgentError::Tool(format!("git worktree remove failed to spawn: {e}")))?;
    if !status.success() {
        return Err(AgentError::Tool(format!(
            "git worktree remove failed for {}",
            worktree_path.display()
        )));
    }
    Ok(())
}

fn is_git_repo(path: &Path) -> bool {
    Command::new("git")
        .current_dir(path)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn init_repo(dir: &Path) {
        Command::new("git")
            .args(["init"])
            .current_dir(dir)
            .status()
            .unwrap();
        Command::new("git")
            .args(["config", "user.email", "t@example.com"])
            .current_dir(dir)
            .status()
            .unwrap();
        Command::new("git")
            .args(["config", "user.name", "test"])
            .current_dir(dir)
            .status()
            .unwrap();
        std::fs::write(dir.join("README.md"), "x").unwrap();
        Command::new("git")
            .args(["add", "."])
            .current_dir(dir)
            .status()
            .unwrap();
        Command::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(dir)
            .status()
            .unwrap();
    }

    #[test]
    fn create_and_remove_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        init_repo(repo);
        let wt_root = repo.join(".laji/worktrees");
        let child = "child-1";
        let path = create(repo, &wt_root, child).unwrap();
        assert!(path.join("README.md").exists());
        remove(repo, &path).unwrap();
        assert!(!path.exists());
    }
}
