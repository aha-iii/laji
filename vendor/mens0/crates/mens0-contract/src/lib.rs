//! # mens0-contract
//!
//! 记忆领域 **DTO 与错误类型**（无 IO、无 SQL、无 gRPC）。
//! Laji、gRPC adapter、MCP 工具层均只依赖本 crate + `mens0-ports`。

mod domain;
mod error;

pub use domain::*;
pub use error::{MemoryError, MemoryResult};
