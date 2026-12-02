//! Retrieval backend 实现。
//!
//! `code` backend 已随代码索引下线（见 crate 文档）。

mod doc;
mod memory;
mod web;

pub use doc::DocRetrievalBackend;
pub use memory::MemoryRecallBackend;
pub use web::WebRetrievalBackend;
