//! 从 daemon 依赖组装 [`RagPipeline`]。

use std::sync::Arc;

use laji_core::{MemoryStore, RagSection, WebToolsSection};
use laji_memory::MemoryPolicy;

use crate::backends::{DocRetrievalBackend, MemoryRecallBackend, WebRetrievalBackend};
use crate::pipeline::RagPipeline;

/// 构建 Retrieval Plane；`plugin_backends` 来自 ExtensionRegistry（P2+）。
///
/// 代码 backend 已随代码索引下线（见 crate 文档）：仓库检索不再经过本管线，
/// 由 `builtin:grep` 承担。
pub fn build_pipeline(
    rag: &RagSection,
    memory: Option<Arc<dyn MemoryStore>>,
    memory_policy: MemoryPolicy,
    web_tools: WebToolsSection,
    plugin_backends: Vec<Arc<dyn laji_core::RetrievalBackend>>,
) -> RagPipeline {
    let memory_backend = if rag.backend_enabled("memory") {
        memory.map(|m| MemoryRecallBackend::new(m, memory_policy))
    } else {
        None
    };
    let web = if rag.backend_enabled("web") {
        Some(WebRetrievalBackend::new(web_tools, rag.web_pre_retrieval))
    } else {
        None
    };
    let doc = if rag.backend_enabled("doc") {
        Some(DocRetrievalBackend)
    } else {
        None
    };
    RagPipeline::new(rag.clone(), memory_backend, web, doc, plugin_backends)
}
