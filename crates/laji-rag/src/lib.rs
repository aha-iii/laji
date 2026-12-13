//! # laji-rag
//!
//! Retrieval Plane：多 backend 检索编排（memory recall / web / doc / 插件预留）。
//!
//! **代码 backend 已下线**：仓库检索统一由 `builtin:grep`（ripgrep 子进程）承担，
//! 本 crate 不再依赖 `laji-index`。设计与迁移说明见
//! `docs/代码检索去索引化-设计与迁移.md`。
//!
//! | 模块 | 职责 |
//! |------|------|
//! | [`pipeline`] | `RagPipeline`：bind snippets / memory / 显式引用；并行 retrieve + RRF |
//! | [`backends`] | 各 `RetrievalBackend` 实现 |
//! | [`registry`] | 从 `config.toml [rag]` 组装 pipeline |
//! | [`fuse`] | 多 backend 命中融合 |
//!
//! ## 边界
//!
//! - 依赖 `core` / `memory`；**不依赖** `index` / `context` / `runtime` / `tools`。
//! - memory 写入 / consolidate 不在此 crate；仅 recall 注入。
//! - `laji-context` 仍只收字符串；本 crate 输出由 runtime `ContextPipeline` 转换。

pub mod backends;
pub mod fuse;
pub mod pipeline;
pub mod registry;
mod symbols;
pub mod web;

pub use pipeline::{BindRequest, BindResult, CodeSnippet, RagPipeline};
pub use registry::build_pipeline;
