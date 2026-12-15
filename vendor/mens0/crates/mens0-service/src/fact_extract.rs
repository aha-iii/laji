//! 可选 HTTP LLM fact 提取（失败回退空列表）。

use mens0_contract::{ConversationTurn, MemorySource, RetainSemanticRequest};
use serde::Deserialize;

pub fn http_extract_facts(
    client: &reqwest::blocking::Client,
    url: &str,
    turns: &[ConversationTurn],
    workspace_id: &str,
) -> Vec<RetainSemanticRequest> {
    let payload: Vec<serde_json::Value> = turns
        .iter()
        .map(|t| {
            serde_json::json!({
                "role": t.role,
                "content": t.content,
            })
        })
        .collect();
    let body = serde_json::json!({ "turns": payload });
    let resp = match client.post(url).json(&body).send() {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "extract http failed");
            return Vec::new();
        }
    };
    if !resp.status().is_success() {
        tracing::warn!(status = %resp.status(), "extract http non-success");
        return Vec::new();
    }
    let parsed: HttpFactsResponse = match resp.json() {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(error = %e, "extract http parse failed");
            return Vec::new();
        }
    };
    parsed
        .facts
        .into_iter()
        .filter_map(|f| {
            let content = f.trim().to_string();
            if content.len() < 8 || content.len() > 1024 {
                return None;
            }
            Some(RetainSemanticRequest {
                workspace_id: workspace_id.to_string(),
                content,
                source: MemorySource::Inferred,
                confidence: Some(0.75),
                user_confirmed_inferred: false,
                provenance: Default::default(),
            })
        })
        .collect()
}

#[derive(Deserialize)]
struct HttpFactsResponse {
    facts: Vec<String>,
}
