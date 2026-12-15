//! # mens0-config
//!
//! `config.toml` 结构与 **`[memory]` 注释 SSOT**（见仓库根 `config.example.toml`）。
//! 映射到 `mens0-core` 运行时策略 struct。

mod sections;

pub use sections::{MemoryRootConfig, MemorySection, ServerSection};
