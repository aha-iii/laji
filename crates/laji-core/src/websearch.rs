//! 共享 Web 搜索引擎：多 provider 链式兜底 + 凭据门控自动路由。
//!
//! 供两处消费（避免重复实现）：
//! - `laji-tools`：`builtin:web_search` 工具面
//! - `laji-rag`：`WebRetrievalBackend` 预检索
//!
//! provider 一览（auto 模式按此顺序、凭据可用才入链）：
//! 1. `searxng`    — 自建 SearXNG 实例（`searxng_base_url` / `SEARXNG_BASE_URL`），无 key、国内直连
//! 2. `bocha`      — 博查 AI 搜索 API（`bocha_api_key` / `BOCHA_API_KEY`），国内直连
//! 3. `brave`      — Brave Search API（`brave_api_key` / `BRAVE_SEARCH_API_KEY`），海外
//! 4. `tavily`     — Tavily API（`tavily_api_key` / `TAVILY_API_KEY`），海外
//! 5. `duckduckgo` — 免 key 兜底（Instant Answer + HTML 抓取），大陆网络不可达
//!
//! 兜底语义：链上任一 provider 报错或返回空 → 尝试下一个；全部报错 → 汇总各
//! provider 失败原因返回错误；全部可达但无结果 → 返回空（视为"确实搜不到"）。

use crate::{AgentError, AgentResult, WebToolsSection};
use reqwest::Client;
use url::Url;

#[derive(Debug, Clone)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

/// 解析 provider 兜底链。
///
/// - `search_providers` 非空 → 原样使用（显式链，优先级最高）；
/// - 否则 `search_provider = "auto"` → 凭据门控的默认链（见模块注释）；
/// - 其余取值（brave / bocha / …）→ 单元素链（不自动兜底，保持旧行为）。
pub fn resolve_chain(cfg: &WebToolsSection) -> Vec<String> {
    let explicit: Vec<String> = cfg
        .search_providers
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if !explicit.is_empty() {
        return explicit;
    }
    match cfg.search_provider.trim().to_ascii_lowercase().as_str() {
        "auto" => {
            let mut chain = Vec::new();
            if searxng_base(cfg).is_some() {
                chain.push("searxng".to_string());
            }
            if bocha_key(cfg).is_some() {
                chain.push("bocha".to_string());
            }
            if brave_key(cfg).is_some() {
                chain.push("brave".to_string());
            }
            if tavily_key(cfg).is_some() {
                chain.push("tavily".to_string());
            }
            chain.push("duckduckgo".to_string());
            chain
        }
        other => vec![other.to_string()],
    }
}

/// 按链执行搜索；返回（命中，实际使用的 provider）。
pub async fn search_web(
    client: &Client,
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<(Vec<SearchHit>, String)> {
    let query = query.trim();
    if query.is_empty() {
        return Ok((Vec::new(), "none".to_string()));
    }
    let chain = resolve_chain(cfg);
    let mut failures: Vec<String> = Vec::new();
    let mut any_err = false;

    for label in &chain {
        match run_provider(client, cfg, label, query, limit).await {
            Ok(hits) if !hits.is_empty() => return Ok((hits, label.clone())),
            Ok(_) => failures.push(format!("{label}: empty results")),
            Err(e) => {
                tracing::warn!("web_search provider `{label}` failed: {e}");
                failures.push(format!("{label}: {e}"));
                any_err = true;
            }
        }
    }

    if any_err {
        Err(AgentError::Tool(format!(
            "all search providers failed (chain: [{}]): {}",
            chain.join(", "),
            failures.join("; ")
        )))
    } else {
        Ok((Vec::new(), "none".to_string()))
    }
}

async fn run_provider(
    client: &Client,
    cfg: &WebToolsSection,
    provider: &str,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    match provider {
        "brave" => search_brave(client, cfg, query, limit).await,
        "duckduckgo" => search_duckduckgo(client, query, limit).await,
        "bocha" => search_bocha(client, cfg, query, limit).await,
        "tavily" => search_tavily(client, cfg, query, limit).await,
        "searxng" => search_searxng(client, cfg, query, limit).await,
        other => Err(AgentError::Tool(format!(
            "unknown search provider `{other}` (supported: searxng, bocha, brave, tavily, duckduckgo)"
        ))),
    }
}

// ---------------------------------------------------------------- 凭据解析

fn cfg_or_env(cfg_val: &str, env_keys: &[&str]) -> Option<String> {
    let t = cfg_val.trim();
    if !t.is_empty() {
        return Some(t.to_string());
    }
    env_keys
        .iter()
        .find_map(|k| std::env::var(k).ok())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub fn brave_key(cfg: &WebToolsSection) -> Option<String> {
    cfg_or_env(
        &cfg.brave_api_key,
        &["BRAVE_SEARCH_API_KEY", "BRAVE_API_KEY"],
    )
}

pub fn bocha_key(cfg: &WebToolsSection) -> Option<String> {
    cfg_or_env(&cfg.bocha_api_key, &["BOCHA_API_KEY"])
}

pub fn tavily_key(cfg: &WebToolsSection) -> Option<String> {
    cfg_or_env(&cfg.tavily_api_key, &["TAVILY_API_KEY"])
}

pub fn searxng_base(cfg: &WebToolsSection) -> Option<String> {
    cfg_or_env(&cfg.searxng_base_url, &["SEARXNG_BASE_URL"])
}

// ---------------------------------------------------------------- provider 实现

async fn search_bocha(
    client: &Client,
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    let key =
        bocha_key(cfg).ok_or_else(|| AgentError::Tool("Bocha API key not configured".into()))?;
    let resp = client
        .post("https://api.bochaai.com/v1/web-search")
        .header("Authorization", format!("Bearer {key}"))
        .json(&serde_json::json!({
            "query": query,
            "count": limit,
            "summary": true
        }))
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("Bocha search request failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(AgentError::Tool(format!(
            "Bocha search HTTP {}",
            resp.status()
        )));
    }
    #[derive(serde::Deserialize)]
    struct BochaResp {
        #[serde(default)]
        data: Option<BochaData>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BochaData {
        #[serde(default)]
        web_pages: Option<BochaWebPages>,
    }
    #[derive(serde::Deserialize)]
    struct BochaWebPages {
        #[serde(default)]
        value: Vec<BochaPage>,
    }
    #[derive(serde::Deserialize)]
    struct BochaPage {
        #[serde(default)]
        name: String,
        #[serde(default)]
        url: String,
        #[serde(default)]
        snippet: String,
        #[serde(default)]
        summary: String,
    }
    let body: BochaResp = resp
        .json()
        .await
        .map_err(|e| AgentError::Tool(format!("Bocha search parse failed: {e}")))?;
    Ok(body
        .data
        .and_then(|d| d.web_pages)
        .map(|w| w.value)
        .unwrap_or_default()
        .into_iter()
        .take(limit)
        .map(|r| {
            let snippet = if r.snippet.trim().is_empty() {
                r.summary
            } else {
                r.snippet
            };
            SearchHit {
                title: r.name,
                url: r.url,
                snippet,
            }
        })
        .collect())
}

async fn search_tavily(
    client: &Client,
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    let key =
        tavily_key(cfg).ok_or_else(|| AgentError::Tool("Tavily API key not configured".into()))?;
    let resp = client
        .post("https://api.tavily.com/search")
        .header("Authorization", format!("Bearer {key}"))
        .json(&serde_json::json!({
            "query": query,
            "max_results": limit
        }))
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("Tavily search request failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(AgentError::Tool(format!(
            "Tavily search HTTP {}",
            resp.status()
        )));
    }
    #[derive(serde::Deserialize)]
    struct TavilyResp {
        #[serde(default)]
        results: Vec<TavilyResult>,
    }
    #[derive(serde::Deserialize)]
    struct TavilyResult {
        #[serde(default)]
        title: String,
        #[serde(default)]
        url: String,
        #[serde(default, rename = "content")]
        snippet: String,
    }
    let body: TavilyResp = resp
        .json()
        .await
        .map_err(|e| AgentError::Tool(format!("Tavily search parse failed: {e}")))?;
    Ok(body
        .results
        .into_iter()
        .take(limit)
        .map(|r| SearchHit {
            title: r.title,
            url: r.url,
            snippet: r.snippet,
        })
        .collect())
}

async fn search_searxng(
    client: &Client,
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    let base = searxng_base(cfg)
        .ok_or_else(|| AgentError::Tool("SearXNG base URL not configured".into()))?;
    let base = base.trim_end_matches('/');
    // SearXNG 需在 settings.yml 启用 `formats: [html, json]`，否则返回 403。
    let url = Url::parse_with_params(
        &format!("{base}/search"),
        &[("q", query), ("format", "json")],
    )
    .map_err(|e| AgentError::Tool(format!("invalid SearXNG base URL: {e}")))?;
    let resp = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("SearXNG search request failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(AgentError::Tool(format!(
            "SearXNG search HTTP {} (json format enabled in settings.yml?)",
            resp.status()
        )));
    }
    #[derive(serde::Deserialize)]
    struct SearxResp {
        #[serde(default)]
        results: Vec<SearxResult>,
    }
    #[derive(serde::Deserialize)]
    struct SearxResult {
        #[serde(default)]
        title: String,
        #[serde(default)]
        url: String,
        #[serde(default, rename = "content")]
        snippet: String,
    }
    let body: SearxResp = resp
        .json()
        .await
        .map_err(|e| AgentError::Tool(format!("SearXNG search parse failed: {e}")))?;
    Ok(body
        .results
        .into_iter()
        .take(limit)
        .map(|r| SearchHit {
            title: r.title,
            url: r.url,
            snippet: r.snippet,
        })
        .collect())
}

async fn search_brave(
    client: &Client,
    cfg: &WebToolsSection,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    let key =
        brave_key(cfg).ok_or_else(|| AgentError::Tool("Brave API key not configured".into()))?;
    let url = Url::parse_with_params(
        "https://api.search.brave.com/res/v1/web/search",
        &[("q", query), ("count", &limit.to_string())],
    )
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    let resp = client
        .get(url)
        .header("X-Subscription-Token", key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("Brave search request failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(AgentError::Tool(format!(
            "Brave search HTTP {}",
            resp.status()
        )));
    }
    #[derive(serde::Deserialize)]
    struct BraveResp {
        #[serde(default)]
        web: Option<BraveWeb>,
    }
    #[derive(serde::Deserialize)]
    struct BraveWeb {
        #[serde(default)]
        results: Vec<BraveResult>,
    }
    #[derive(serde::Deserialize)]
    struct BraveResult {
        #[serde(default)]
        title: String,
        #[serde(default)]
        url: String,
        #[serde(default)]
        description: String,
    }
    let body: BraveResp = resp
        .json()
        .await
        .map_err(|e| AgentError::Tool(format!("Brave search parse failed: {e}")))?;
    Ok(body
        .web
        .map(|w| w.results)
        .unwrap_or_default()
        .into_iter()
        .take(limit)
        .map(|r| SearchHit {
            title: r.title,
            url: r.url,
            snippet: r.description,
        })
        .collect())
}

async fn search_duckduckgo(
    client: &Client,
    query: &str,
    limit: usize,
) -> AgentResult<Vec<SearchHit>> {
    // Instant Answer API — fast for facts; may be sparse for niche queries.
    let ia_url = Url::parse_with_params(
        "https://api.duckduckgo.com/",
        &[
            ("q", query),
            ("format", "json"),
            ("no_html", "1"),
            ("skip_disambig", "1"),
        ],
    )
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    let mut hits = Vec::new();
    if let Ok(resp) = client.get(ia_url).send().await {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<serde_json::Value>().await {
                if let Some(abs) = v.get("AbstractText").and_then(|x| x.as_str()) {
                    if !abs.trim().is_empty() {
                        let url = v.get("AbstractURL").and_then(|x| x.as_str()).unwrap_or("");
                        hits.push(SearchHit {
                            title: v
                                .get("Heading")
                                .and_then(|x| x.as_str())
                                .unwrap_or("Instant answer")
                                .to_string(),
                            url: url.to_string(),
                            snippet: abs.to_string(),
                        });
                    }
                }
            }
        }
    }

    if hits.len() < limit {
        let html_url = Url::parse_with_params("https://html.duckduckgo.com/html/", &[("q", query)])
            .map_err(|e| AgentError::Tool(e.to_string()))?;
        let resp = client
            .get(html_url)
            .header("Accept", "text/html")
            .send()
            .await
            .map_err(|e| AgentError::Tool(format!("DuckDuckGo HTML search failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(AgentError::Tool(format!(
                "DuckDuckGo search HTTP {}",
                resp.status()
            )));
        }
        let html = resp
            .text()
            .await
            .map_err(|e| AgentError::Tool(format!("read DuckDuckGo HTML failed: {e}")))?;
        hits.extend(parse_ddg_html(&html, limit.saturating_sub(hits.len())));
    }

    Ok(hits)
}

fn parse_ddg_html(html: &str, limit: usize) -> Vec<SearchHit> {
    let mut hits = Vec::new();
    // DuckDuckGo HTML: <a rel="nofollow" class="result__a" href="...">title</a>
    let link_re =
        regex::Regex::new(r#"(?is)class="result__a"[^>]*href="([^"]+)"[^>]*>([^<]+)</a>"#).unwrap();
    let snippet_re = regex::Regex::new(r#"(?is)class="result__snippet"[^>]*>([^<]+)"#).unwrap();
    let snippets: Vec<String> = snippet_re
        .captures_iter(html)
        .map(|c| html_unescape(c.get(1).map(|m| m.as_str()).unwrap_or("")))
        .collect();
    for (i, cap) in link_re.captures_iter(html).enumerate() {
        if hits.len() >= limit {
            break;
        }
        let url = html_unescape(cap.get(1).map(|m| m.as_str()).unwrap_or(""));
        let title = html_unescape(cap.get(2).map(|m| m.as_str()).unwrap_or(""));
        if url.is_empty() || title.is_empty() {
            continue;
        }
        let snippet = snippets.get(i).cloned().unwrap_or_default();
        hits.push(SearchHit {
            title,
            url,
            snippet,
        });
    }
    hits
}

fn html_unescape(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> WebToolsSection {
        WebToolsSection::default()
    }

    #[test]
    fn auto_chain_defaults_to_ddg_only() {
        let mut c = cfg();
        c.search_provider = "auto".into();
        assert_eq!(resolve_chain(&c), vec!["duckduckgo".to_string()]);
    }

    #[test]
    fn auto_chain_orders_by_credential_availability() {
        let mut c = cfg();
        c.search_provider = "auto".into();
        c.searxng_base_url = "http://192.168.1.10:8080".into();
        c.bocha_api_key = "k-bocha".into();
        assert_eq!(
            resolve_chain(&c),
            vec![
                "searxng".to_string(),
                "bocha".to_string(),
                "duckduckgo".to_string()
            ]
        );
    }

    #[test]
    fn explicit_chain_wins_over_auto() {
        let mut c = cfg();
        c.search_provider = "auto".into();
        c.search_providers = vec!["bocha".into(), "brave".into(), "duckduckgo".into()];
        assert_eq!(
            resolve_chain(&c),
            vec![
                "bocha".to_string(),
                "brave".to_string(),
                "duckduckgo".to_string()
            ]
        );
    }

    #[test]
    fn single_provider_keeps_legacy_behavior() {
        let mut c = cfg();
        c.search_provider = "brave".into();
        assert_eq!(resolve_chain(&c), vec!["brave".to_string()]);
    }

    #[test]
    fn cfg_key_takes_precedence_over_env_shape() {
        // cfg 值非空时直接采用，不依赖环境变量。
        let mut c = cfg();
        c.bocha_api_key = "from-config".into();
        assert_eq!(bocha_key(&c).as_deref(), Some("from-config"));
    }
}
