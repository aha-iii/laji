//! 本地 RuntimeBackend 占位：为 `isolation=remote` 提供可验收的 Phase D stub。
//!
//! 在 workspace 下创建 `.laji/remote-runs/<handle_id>/` 目录树副本（跳过 `.laji` / `.nerve`），
//! 子 Run 在该目录执行；teardown 时删除。

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, RuntimeBackend, RuntimeHandle, RuntimeSpec};
use uuid::Uuid;

use crate::workspace_copy::copy_workspace_tree;

/// id = `"local"`；与 `[runtime.subagent].remote_backend = "local"` 对齐。
pub struct LocalRuntimeBackend;

impl LocalRuntimeBackend {
    pub fn new() -> Self {
        Self
    }

    fn remote_root(workspace: &Path) -> PathBuf {
        workspace
            .join(laji_core::workspace_agent::DIR)
            .join("remote-runs")
    }
}

impl Default for LocalRuntimeBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl RuntimeBackend for LocalRuntimeBackend {
    fn id(&self) -> &str {
        "local"
    }

    async fn prepare(&self, spec: &RuntimeSpec) -> AgentResult<RuntimeHandle> {
        let workspace = PathBuf::from(&spec.workspace_root);
        if !workspace.is_dir() {
            return Err(AgentError::Tool(format!(
                "local runtime backend: workspace {} is not a directory",
                workspace.display()
            )));
        }
        let handle_id = Uuid::new_v4().to_string();
        let dest = Self::remote_root(&workspace).join(&handle_id);
        if dest.exists() {
            return Err(AgentError::Tool(format!(
                "local runtime backend: destination already exists: {}",
                dest.display()
            )));
        }
        std::fs::create_dir_all(&dest)
            .map_err(|e| AgentError::Tool(format!("mkdir remote run: {e}")))?;
        copy_workspace_tree(&workspace, &dest)?;
        Ok(RuntimeHandle {
            backend_id: self.id().to_string(),
            handle_id,
            workspace_root: dest.to_string_lossy().into_owned(),
            docker_container: None,
        })
    }

    async fn teardown(&self, handle: &RuntimeHandle) -> AgentResult<()> {
        let path = PathBuf::from(&handle.workspace_root);
        if !path.exists() {
            return Ok(());
        }
        std::fs::remove_dir_all(&path).map_err(|e| {
            AgentError::Tool(format!(
                "local runtime backend teardown {}: {e}",
                path.display()
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prepare_and_teardown_local_copy() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("lib.rs"), "fn main() {}").unwrap();
        let spec = RuntimeSpec {
            backend_id: "local".into(),
            workspace_root: tmp.path().to_string_lossy().into_owned(),
            git_url: None,
            git_ref: None,
            egress_allowlist: vec![],
        };
        let backend = LocalRuntimeBackend::new();
        let handle = backend.prepare(&spec).await.unwrap();
        assert!(Path::new(&handle.workspace_root).join("lib.rs").is_file());
        assert!(!Path::new(&handle.workspace_root).join(".laji").exists());
        backend.teardown(&handle).await.unwrap();
        assert!(!Path::new(&handle.workspace_root).exists());
    }
}
