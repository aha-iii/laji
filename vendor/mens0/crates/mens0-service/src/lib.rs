//! # mens0-service
//!
//! 编排层：encode / belief / recall / 巩固 / 再巩固 / inject 格式化。
//! **禁止** SQL、gRPC；仅依赖 [`MemoryRepository`](mens0_ports::MemoryRepository)。

mod belief;
mod consolidate;
mod embedding;
mod engine;
mod fact_extract;
mod format;
mod ingest;
mod recall_facade;
mod reconsolidation_job;
mod session_pipeline;
mod write_pipeline;

pub use belief::{belief_from_config, HttpBeliefArbitrator, RuleBeliefArbitrator};
pub use consolidate::{consolidate_all_due, consolidate_workspace, ConsolidateReport};
pub use embedding::{embedding_from_config, HttpEmbeddingBackend};
pub use engine::MemoryEngine;
pub use format::format_inject_plan;
pub use recall_facade::RecallFacade;
pub use reconsolidation_job::ReconsolidationJob;
pub use session_pipeline::SessionPipeline;
pub use write_pipeline::WritePipeline;
