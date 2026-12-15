//! P1：可选向量召回后端（插件或本地模型）。

use mens0_contract::MemoryResult;

/// 文本 embedding；`recall` hybrid 模式在 `RecallPolicy` 开启时调用。
pub trait EmbeddingBackend: Send + Sync {
    fn embed(&self, texts: &[String]) -> MemoryResult<Vec<Vec<f32>>>;

    /// 向量空间标识：持久化缓存按它分区。
    ///
    /// 换模型（或换到维度不同的模型）必须换名字，否则会拿旧空间的向量算余弦。
    fn model(&self) -> &str {
        "default"
    }
}
