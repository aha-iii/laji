//! 项目级 `.laji/hooks.toml` 加载（对标 Cursor hooks.json）；兼容旧 `.nerve/hooks.toml`。

use std::path::Path;
use std::sync::Arc;

use laji_core::{HookEvent, RunHook};
use serde::Deserialize;
use tracing::warn;

use super::command_hook::CommandHook;
use super::HookRunner;

#[derive(Debug, Deserialize)]
struct WorkspaceHooksFile {
    #[serde(default)]
    hooks: Vec<WorkspaceHookEntry>,
}

#[derive(Debug, Deserialize)]
struct WorkspaceHookEntry {
    event: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    timeout_ms: u64,
}

const HOOKS_FILES: [&str; 2] = [".laji/hooks.toml", ".nerve/hooks.toml"];

/// 合并插件 hooks 与 workspace hooks，供单次 Run 使用。
pub fn runner_for_workspace(base: &HookRunner, workspace: &Path) -> HookRunner {
    let mut runner = base.clone();
    load_workspace_hooks(workspace, &mut runner);
    runner
}

fn load_workspace_hooks(workspace: &Path, runner: &mut HookRunner) {
    let path = HOOKS_FILES
        .iter()
        .map(|rel| workspace.join(rel))
        .find(|p| p.is_file());
    let Some(path) = path else {
        return;
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) => {
            warn!(path = %path.display(), error = %e, "failed to read workspace hooks");
            return;
        }
    };
    let file: WorkspaceHooksFile = match toml::from_str(&text) {
        Ok(f) => f,
        Err(e) => {
            warn!(path = %path.display(), error = %e, "invalid workspace hooks.toml");
            return;
        }
    };
    for (i, h) in file.hooks.into_iter().enumerate() {
        let Some(event) = HookEvent::parse(&h.event) else {
            warn!(path = %path.display(), index = i, event = %h.event, "unknown hook event");
            continue;
        };
        if h.command.trim().is_empty() {
            continue;
        }
        runner.register(Arc::new(CommandHook::new(
            format!("workspace:{i}"),
            vec![event],
            h.command,
            h.args,
            workspace.to_path_buf(),
            h.timeout_ms,
        )));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_hooks_from_laji_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let laji = tmp.path().join(".laji");
        std::fs::create_dir_all(&laji).unwrap();
        std::fs::write(
            laji.join("hooks.toml"),
            r#"
[[hooks]]
event = "subagent_start"
command = "echo"
args = ["ok"]
"#,
        )
        .unwrap();
        let mut runner = HookRunner::default();
        load_workspace_hooks(tmp.path(), &mut runner);
        assert!(!runner.is_empty());
    }

    #[test]
    fn loads_hooks_from_legacy_nerve_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let nerve = tmp.path().join(".nerve");
        std::fs::create_dir_all(&nerve).unwrap();
        std::fs::write(
            nerve.join("hooks.toml"),
            r#"
[[hooks]]
event = "subagent_start"
command = "echo"
args = ["legacy"]
"#,
        )
        .unwrap();
        let mut runner = HookRunner::default();
        load_workspace_hooks(tmp.path(), &mut runner);
        assert!(!runner.is_empty());
    }
}
