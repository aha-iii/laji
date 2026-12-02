//! 文档检索 backend（v1 stub）；P2 接 PDF / wiki 与 `MediaDecoder`。

use async_trait::async_trait;
use laji_core::{AgentResult, RetrievalBackend, RetrievalHit, RetrievalQuery};

/// 占位 backend；manifest `contributions.retrieval_backends` P2 落地前返回空。
#[derive(Clone)]
pub struct DocRetrievalBackend;

#[async_trait]
impl RetrievalBackend for DocRetrievalBackend {
    fn id(&self) -> &str {
        "doc"
    }

    fn supports(&self, query: &RetrievalQuery) -> bool {
        let combined = format!("{} {}", query.user_prompt, query.texts.join(" ")).to_lowercase();
        combined.contains(".pdf")
            || combined.contains("wiki")
            || combined.contains("confluence")
            || combined.contains("notion")
    }

    async fn retrieve(&self, _query: &RetrievalQuery) -> AgentResult<Vec<RetrievalHit>> {
        Ok(Vec::new())
    }
}
