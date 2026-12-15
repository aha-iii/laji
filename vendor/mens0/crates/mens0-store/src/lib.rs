//! # mens0-store
//!
//! [`MemoryRepository`](mens0_ports::MemoryRepository) 的 SQLite 实现。
//! DDL 仅来自 `migrations/`；本 crate **禁止** `CREATE TABLE` 字符串散落业务路径。

mod schema;
mod sqlite;

pub use sqlite::SqliteMemoryStore;
