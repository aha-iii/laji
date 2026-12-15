use thiserror::Error;

/// 记忆服务错误；生产路径带可读上下文，不吞底层 `rusqlite` 细节到 API 外时可再映射。
#[derive(Debug, Error)]
#[error("{0}")]
pub struct MemoryError(pub String);

pub type MemoryResult<T> = Result<T, MemoryError>;
