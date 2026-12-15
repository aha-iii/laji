//! 条目向量的持久化载体。

/// 一条算好的条目向量。
///
/// `content_hash` 是失效键：召回时只在表内哈希与当前正文哈希一致时才复用，
/// 正文被改写、被再巩固修订都不需要显式清理缓存。
#[derive(Debug, Clone, PartialEq)]
pub struct CachedEmbedding {
    pub entry_id: String,
    pub content_hash: String,
    pub vec: Vec<f32>,
}

impl CachedEmbedding {
    pub fn new(
        entry_id: impl Into<String>,
        content_hash: impl Into<String>,
        vec: Vec<f32>,
    ) -> Self {
        Self {
            entry_id: entry_id.into(),
            content_hash: content_hash.into(),
            vec,
        }
    }
}
