//! Web 预检索 backend：`intent=off_repo` 且 `[rag].web_pre_retrieval = true` 时启用。

use async_trait::async_trait;
use laji_core::{
    AgentResult, RetrievalBackend, RetrievalHit, RetrievalQuery, RetrievalSource, WebToolsSection,
};

use crate::web::search_web;

#[derive(Clone)]
pub struct WebRetrievalBackend {
    pub(crate) cfg: WebToolsSection,
    pub(crate) pre_retrieval_enabled: bool,
}

impl WebRetrievalBackend {
    pub fn new(cfg: WebToolsSection, pre_retrieval_enabled: bool) -> Self {
        Self {
            cfg,
            pre_retrieval_enabled,
        }
    }
}

#[async_trait]
impl RetrievalBackend for WebRetrievalBackend {
    fn id(&self) -> &str {
        "web"
    }

    fn supports(&self, query: &RetrievalQuery) -> bool {
        if !self.pre_retrieval_enabled {
            return false;
        }
        matches!(
            query.intent.trim().to_lowercase().as_str(),
            "off_repo" | "general"
        )
    }

    async fn retrieve(&self, query: &RetrievalQuery) -> AgentResult<Vec<RetrievalHit>> {
        let q = query
            .texts
            .first()
            .map(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(query.user_prompt.as_str());
        let limit = query.budget.max_hits.clamp(1, 10);
        let raw = search_web(&self.cfg, q, limit).await?;
        Ok(raw
            .into_iter()
            .enumerate()
            .map(|(rank, h)| RetrievalHit {
                source: RetrievalSource::Web,
                path: h.url.clone(),
                start_line: 0,
                end_line: 0,
                symbol: Some(h.title.clone()),
                score: 1.0 / (rank as f64 + 1.0),
                text: format!("{}\n{}", h.title, h.snippet),
            })
            .collect())
    }
}
