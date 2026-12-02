//! IDE 桥 HTTP 辅助（LSP / diagnostics / fix-lints / browser）。

use laji_core::{current_run, AgentError, AgentResult};
use reqwest::Client;
use serde_json::Value;

pub fn bridge_base_url() -> Option<String> {
    current_run()
        .and_then(|r| r.ide_bridge_url.clone())
        .filter(|u| !u.trim().is_empty())
}

pub fn require_bridge() -> AgentResult<String> {
    bridge_base_url().ok_or_else(|| {
        AgentError::Tool(
            "IDE bridge not connected; use the VS Code / IDE extension with an open workspace"
                .into(),
        )
    })
}

pub async fn bridge_get(
    client: &Client,
    base: &str,
    path: &str,
    params: &[(&str, String)],
) -> AgentResult<Value> {
    let url = reqwest::Url::parse_with_params(
        &format!("{}{}", base.trim_end_matches('/'), path),
        &params
            .iter()
            .map(|(k, v)| (*k, v.as_str()))
            .collect::<Vec<_>>(),
    )
    .map_err(|e| AgentError::Tool(format!("invalid bridge URL: {e}")))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("IDE bridge request failed: {e}")))?;
    parse_bridge_json(resp).await
}

pub async fn bridge_post(
    client: &Client,
    base: &str,
    path: &str,
    body: &Value,
) -> AgentResult<Value> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = client
        .post(&url)
        .json(body)
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("IDE bridge request failed: {e}")))?;
    parse_bridge_json(resp).await
}

async fn parse_bridge_json(resp: reqwest::Response) -> AgentResult<Value> {
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| AgentError::Tool(format!("read IDE bridge body failed: {e}")))?;
    if !status.is_success() {
        return Err(AgentError::Tool(format!(
            "IDE bridge HTTP {status}: {text}"
        )));
    }
    serde_json::from_str(&text)
        .map_err(|e| AgentError::Tool(format!("parse IDE bridge JSON failed: {e}")))
}
