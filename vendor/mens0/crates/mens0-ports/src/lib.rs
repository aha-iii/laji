//! # mens0-ports
//!
//! 记忆子系统 **Port trait**（扩展点 SSOT）。Store / 插件 / 测试 mock 实现这些 trait，
//! `service` 只依赖 trait，不依赖 SQLite。

mod belief_arbitrator;
mod embedding;
mod hooks;
mod repository;

pub use belief_arbitrator::BeliefArbitrator;
pub use embedding::EmbeddingBackend;
pub use hooks::{HookOutcome, MemoryWriteHook, MemoryWriteHookContext};
pub use repository::MemoryRepository;
