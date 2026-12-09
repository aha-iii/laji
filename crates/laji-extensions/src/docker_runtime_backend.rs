//! Docker RuntimeBackend：`isolation=remote` + `remote_backend = "docker"`。
//!
//! 在宿主复制 workspace 到 `.laji/docker-runs/<id>/`，挂载进短生命周期容器；
//! 子 Run 的 `run_terminal` 经 `docker exec` 在容器内执行（见 `RunContext.sandbox_docker`）。

use std::path::{Path, PathBuf};
use std::process::Stdio;

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, RuntimeBackend, RuntimeHandle, RuntimeSpec};
use tokio::process::Command;
use uuid::Uuid;

use crate::workspace_copy::copy_workspace_tree;

const DEFAULT_IMAGE: &str = "alpine:3.20";

/// id = `"docker"`；需宿主 `docker` CLI 与 daemon 可用。
pub struct DockerRuntimeBackend {
    pub image: String,
}

impl DockerRuntimeBackend {
    pub fn new(image: impl Into<String>) -> Self {
        Self {
            image: image.into(),
        }
    }

    fn runs_root(workspace: &Path) -> PathBuf {
        workspace
            .join(laji_core::workspace_agent::DIR)
            .join("docker-runs")
    }

    async fn docker_ok() -> Result<(), AgentError> {
        let status = Command::new("docker")
            .args(["info"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|e| {
                AgentError::Tool(format!(
                    "docker runtime backend: failed to run `docker info`: {e}"
                ))
            })?;
        if status.success() {
            Ok(())
        } else {
            Err(AgentError::Tool(
                "docker runtime backend requires a running Docker daemon (`docker info` failed)"
                    .into(),
            ))
        }
    }
}

impl Default for DockerRuntimeBackend {
    fn default() -> Self {
        Self::new(DEFAULT_IMAGE)
    }
}

#[async_trait]
impl RuntimeBackend for DockerRuntimeBackend {
    fn id(&self) -> &str {
        "docker"
    }

    async fn prepare(&self, spec: &RuntimeSpec) -> AgentResult<RuntimeHandle> {
        Self::docker_ok().await?;
        let workspace = PathBuf::from(&spec.workspace_root);
        if !workspace.is_dir() {
            return Err(AgentError::Tool(format!(
                "docker runtime backend: workspace {} is not a directory",
                workspace.display()
            )));
        }
        let handle_id = Uuid::new_v4().to_string();
        let container = format!("laji-sub-{}", &handle_id[..8]);
        let host_root = Self::runs_root(&workspace).join(&handle_id);
        if host_root.exists() {
            return Err(AgentError::Tool(format!(
                "docker runtime backend: path already exists: {}",
                host_root.display()
            )));
        }
        std::fs::create_dir_all(&host_root)
            .map_err(|e| AgentError::Tool(format!("mkdir docker run: {e}")))?;
        copy_workspace_tree(&workspace, &host_root)?;

        let host_abs = host_root
            .canonicalize()
            .map_err(|e| AgentError::Tool(format!("canonicalize docker mount: {e}")))?;
        let mount = format!("{}:/workspace", host_abs.display());
        let mut docker_args: Vec<&str> = vec![
            "run",
            "-d",
            "--name",
            &container,
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--pids-limit=256",
            "--memory=2g",
        ];
        if spec.egress_allowlist.is_empty() {
            docker_args.push("--network=none");
        }
        docker_args.extend(["-v", &mount, "-w", "/workspace", &self.image, "sleep", "3600"]);
        let output = Command::new("docker")
            .args(&docker_args)
            .output()
            .await
            .map_err(|e| AgentError::Tool(format!("docker run failed to spawn: {e}")))?;
        if !output.status.success() {
            let _ = std::fs::remove_dir_all(&host_root);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(AgentError::Tool(format!("docker run failed: {stderr}")));
        }

        Ok(RuntimeHandle {
            backend_id: self.id().to_string(),
            handle_id: container.clone(),
            workspace_root: host_root.to_string_lossy().into_owned(),
            docker_container: Some(container),
        })
    }

    async fn teardown(&self, handle: &RuntimeHandle) -> AgentResult<()> {
        let _output = Command::new("docker")
            .args(["rm", "-f", &handle.handle_id])
            .output()
            .await
            .map_err(|e| AgentError::Tool(format!("docker rm failed to spawn: {e}")))?;
        let path = PathBuf::from(&handle.workspace_root);
        if path.exists() {
            std::fs::remove_dir_all(&path).map_err(|e| {
                AgentError::Tool(format!(
                    "docker runtime backend teardown {}: {e}",
                    path.display()
                ))
            })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn docker_available() -> bool {
        Command::new("docker")
            .args(["info"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[tokio::test]
    async fn prepare_and_teardown_when_docker_available() {
        if !docker_available() {
            eprintln!("skip: docker not available");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("lib.rs"), "fn main() {}").unwrap();
        let spec = RuntimeSpec {
            backend_id: "docker".into(),
            workspace_root: tmp.path().to_string_lossy().into_owned(),
            git_url: None,
            git_ref: None,
            egress_allowlist: vec![],
        };
        let backend = DockerRuntimeBackend::default();
        let handle = backend.prepare(&spec).await.unwrap();
        assert!(handle.docker_container.is_some());
        assert!(Path::new(&handle.workspace_root).join("lib.rs").is_file());
        backend.teardown(&handle).await.unwrap();
        assert!(!Path::new(&handle.workspace_root).exists());
    }
}
