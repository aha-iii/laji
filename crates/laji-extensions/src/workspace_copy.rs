//! 子 Run 远端 workspace 目录树复制（local / docker backend 共用）。

use std::path::Path;

use laji_core::{AgentError, AgentResult};

/// 复制 `src` 一级子项到 `dest`（跳过 `.laji` / `.nerve` / `.git`）。
pub fn copy_workspace_tree(src: &Path, dest: &Path) -> AgentResult<()> {
    for entry in std::fs::read_dir(src).map_err(|e| AgentError::Tool(format!("read_dir: {e}")))? {
        let entry = entry.map_err(|e| AgentError::Tool(format!("read_dir entry: {e}")))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == ".laji" || name_str == ".nerve" || name_str == ".git" {
            continue;
        }
        let from = entry.path();
        let to = dest.join(&name);
        if from.is_dir() {
            std::fs::create_dir_all(&to).map_err(|e| AgentError::Tool(format!("mkdir: {e}")))?;
            copy_workspace_tree(&from, &to)?;
        } else {
            std::fs::copy(&from, &to).map_err(|e| {
                AgentError::Tool(format!("copy {} -> {}: {e}", from.display(), to.display()))
            })?;
        }
    }
    Ok(())
}
