//! Web 搜索（多 provider 链式兜底，引擎在 `laji_core::websearch`）；供 `WebRetrievalBackend` 预检索。

use laji_core::{websearch, AgentResult, WebToolsSection};
use reqwest::Client;

#[derive(Debug, Clone)]
pub struct WebSearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

pub fn http_client(timeout_ms: u64) -> Client {
    Client::builder()
        .timeout(std::time::Duration::from_millis(timeout_ms.max(1_000)))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("Laji-Agent/0.1 (+https://github.com/nerve-agent)")
        .build()
        .unwrap_or_else(|_| Client::new())
}

/// 返回结构化命中；空 = 无结果（非错误）。
pub async fn search_web(
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<WebSearchHit>> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let client = http_client(cfg.fetch_timeout_ms);
    let (hits, _provider) = websearch::search_web(&client, cfg, query, limit).await?;
    Ok(hits
        .into_iter()
        .map(|h| WebSearchHit {
            title: h.title,
            url: h.url,
            snippet: h.snippet,
        })
        .collect())
}
