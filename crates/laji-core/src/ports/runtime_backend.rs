//! **Port**：Run 执行后端（local / docker / cloud / k8s）。

use async_trait::async_trait;

use crate::error::AgentResult;

/// 沙箱/运行时准备规格。
#[derive(Debug, Clone)]
pub struct RuntimeSpec {
    pub backend_id: String,
    pub workspace_root: String,
    pub git_url: Option<String>,
    pub git_ref: Option<String>,
    pub egress_allowlist: Vec<String>,
}

/// 已分配的运行时句柄。
#[derive(Debug, Clone)]
pub struct RuntimeHandle {
    pub backend_id: String,
    pub handle_id: String,
    pub workspace_root: String,
    /// `docker` backend：`run_terminal` 经 `docker exec` 在此容器内执行。
    pub docker_container: Option<String>,
}

/// 可插拔 Run 执行环境；Phase D 实现 docker/k8s，Phase A 仅 local stub。
#[async_trait]
pub trait RuntimeBackend: Send + Sync {
    fn id(&self) -> &str;

    async fn prepare(&self, spec: &RuntimeSpec) -> AgentResult<RuntimeHandle>;

    async fn teardown(&self, handle: &RuntimeHandle) -> AgentResult<()>;
}
