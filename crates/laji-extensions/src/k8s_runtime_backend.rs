//! Kubernetes RuntimeBackend 占位：明确 fail-closed，便于配置与后续插件化。

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, RuntimeBackend, RuntimeHandle, RuntimeSpec};

/// id = `"k8s"`；尚未实现 Pod 调度。
pub struct K8sRuntimeBackend;

impl Default for K8sRuntimeBackend {
    fn default() -> Self {
        Self
    }
}

#[async_trait]
impl RuntimeBackend for K8sRuntimeBackend {
    fn id(&self) -> &str {
        "k8s"
    }

    async fn prepare(&self, _spec: &RuntimeSpec) -> AgentResult<RuntimeHandle> {
        Err(AgentError::Tool(
            "k8s runtime backend is not implemented yet; use remote_backend = \"docker\" or \"local\""
                .into(),
        ))
    }

    async fn teardown(&self, _handle: &RuntimeHandle) -> AgentResult<()> {
        Ok(())
    }
}
