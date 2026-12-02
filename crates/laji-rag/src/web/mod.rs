//! Web 预检索 HTTP 客户端（与 `builtin:web_search` 逻辑对齐，供 Retrieval Plane 使用）。

mod search;

pub use search::search_web;
