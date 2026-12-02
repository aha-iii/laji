//! Cursor Cloud Agents API v1 共享客户端：创建 run、SSE 流、对话转 prompt。

#![allow(dead_code)]

use std::time::Duration;

use futures::StreamExt;
use laji_core::{config::CursorCloudSection, AgentError, AgentResult, ChatMessage, Role};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::json;
use tracing::{info, warn};

use crate::utf8_stream::IncrementalUtf8;

#[derive(Debug, Clone)]
pub struct CreateRunResult {
    pub agent_id: String,
    pub run_id: String,
    pub stream_url: String,
}

#[derive(Debug, Clone)]
pub enum CursorStreamChunk {
    TextDelta(String),
    Finished { text: String },
}

pub fn resolve_api_key(cfg: &CursorCloudSection, profile_api_key_env: &str) -> AgentResult<String> {
    if !cfg.api_key.trim().is_empty() {
        return Ok(cfg.api_key.trim().to_string());
    }
    if !profile_api_key_env.trim().is_empty() {
        if let Ok(v) = std::env::var(profile_api_key_env.trim()) {
            if !v.trim().is_empty() {
                return Ok(v.trim().to_string());
            }
        }
    }
    let var = if cfg.api_key_env.trim().is_empty() {
        "CURSOR_API_KEY"
    } else {
        cfg.api_key_env.trim()
    };
    std::env::var(var).map_err(|_| {
        AgentError::Model(format!(
            "cursor: set {var} or [model.cursor].api_key (Cursor Dashboard → API Keys)"
        ))
    })
}

pub fn base_url(cfg: &CursorCloudSection, profile_base_url: &str) -> String {
    if !profile_base_url.trim().is_empty() {
        return profile_base_url.trim().trim_end_matches('/').to_string();
    }
    let b = cfg.api_base.trim().trim_end_matches('/');
    if b.is_empty() {
        "https://api.cursor.com".to_string()
    } else {
        b.to_string()
    }
}

pub fn use_repo(cfg: &CursorCloudSection) -> bool {
    !cfg.repo_url.trim().is_empty()
}

pub fn normalize_cursor_model_id(raw: &str) -> String {
    match raw.trim() {
        "" => String::new(),
        "auto" => "default".into(),
        "composer" | "composer-latest" | "composer-2" | "composer-2-5" => "composer-2.5".into(),
        other => other.to_string(),
    }
}

pub fn effective_model_id(cfg: &CursorCloudSection, profile_model_id: &str) -> Option<String> {
    let raw = if !profile_model_id.trim().is_empty() {
        profile_model_id.trim()
    } else if !cfg.model_id.trim().is_empty() {
        cfg.model_id.trim()
    } else {
        return None;
    };
    let id = normalize_cursor_model_id(raw);
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

pub fn model_params_for(cfg: &CursorCloudSection, model_id: &str) -> Vec<serde_json::Value> {
    let id = normalize_cursor_model_id(model_id);
    // Ultra 账号 Auto = `default`，variants 仅允许空 params；`optimize_for` 只给 `auto-smart`。
    if id == "auto-smart" {
        return cfg
            .model_params
            .iter()
            .filter(|p| !p.id.trim().is_empty())
            .map(|p| {
                json!({
                    "id": p.id.trim(),
                    "value": p.value.trim(),
                })
            })
            .collect();
    }
    if id.starts_with("composer") {
        return cfg
            .composer_params
            .iter()
            .filter(|p| !p.id.trim().is_empty())
            .map(|p| {
                json!({
                    "id": p.id.trim(),
                    "value": p.value.trim(),
                })
            })
            .collect();
    }
    Vec::new()
}

pub fn build_model_json(
    cfg: &CursorCloudSection,
    profile_model_id: &str,
) -> Option<serde_json::Value> {
    let id = effective_model_id(cfg, profile_model_id)?;
    let mut model = json!({ "id": id });
    let params = model_params_for(cfg, &id);
    if !params.is_empty() {
        model["params"] = json!(params);
    }
    Some(model)
}

/// 将 Loop 对话历史压成 Cloud Agent 单轮 prompt（Cursor API 无 Chat Completions）。
pub fn messages_to_prompt(messages: &[ChatMessage]) -> String {
    let mut out = String::from(
        "You are a plan/inference backend for Laji (Laji) — not a standalone Cursor agent. \
Do NOT execute agent operations (browse repo, edit files, run commands, push commits, or open PRs). \
Answer the user's latest message directly in plain language. \
You do not have access to the user's local filesystem unless context is pasted below.\n",
    );
    for msg in messages {
        let label = match msg.role {
            Role::System => "System",
            Role::User => "User",
            Role::Assistant => "Assistant",
            Role::Tool => "Tool result",
        };
        out.push_str("\n\n## ");
        out.push_str(label);
        if msg.role == Role::Tool {
            if let Some(id) = &msg.tool_call_id {
                out.push_str(" (");
                out.push_str(id);
                out.push(')');
            }
        }
        out.push_str("\n");
        out.push_str(msg.content.trim());
        if let Some(tcs) = &msg.tool_calls {
            for tc in tcs {
                out.push_str("\n\n[tool_call ");
                out.push_str(&tc.name);
                out.push_str("]\n");
                out.push_str(tc.arguments_json.trim());
            }
        }
    }
    out
}

pub async fn create_run(
    http: &reqwest::Client,
    cfg: &CursorCloudSection,
    api_key: &str,
    profile_model_id: &str,
    profile_base_url: &str,
    prompt_text: &str,
) -> AgentResult<CreateRunResult> {
    let mut body = json!({
        "prompt": { "text": prompt_text },
        "mode": cfg.mode,
        "autoCreatePR": cfg.auto_create_pr,
    });
    if use_repo(cfg) {
        body["repos"] = json!([{
            "url": cfg.repo_url.trim(),
            "startingRef": cfg.starting_ref,
        }]);
    }
    if let Some(model) = build_model_json(cfg, profile_model_id) {
        body["model"] = model;
    }

    let url = format!("{}/v1/agents", base_url(cfg, profile_base_url));
    if use_repo(cfg) {
        info!(repo = %cfg.repo_url, "cursor model: creating cloud agent run (with repo)");
    } else {
        info!("cursor model: creating no-repo cloud agent run");
    }

    let resp = http
        .post(&url)
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .header(CONTENT_TYPE, "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| AgentError::Model(format!("cursor create agent: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(AgentError::Model(format!(
            "cursor create agent HTTP {status}: {text}"
        )));
    }

    let created: CreateAgentResponse = resp
        .json()
        .await
        .map_err(|e| AgentError::Model(format!("cursor create agent decode: {e}")))?;

    let agent_id = created.agent.id;
    let run_id = created.run.id;
    let stream_url = format!(
        "{}/v1/agents/{agent_id}/runs/{run_id}/stream",
        base_url(cfg, profile_base_url)
    );
    Ok(CreateRunResult {
        agent_id,
        run_id,
        stream_url,
    })
}

pub async fn stream_run_chunks(
    http: &reqwest::Client,
    stream_url: &str,
    api_key: &str,
) -> AgentResult<Vec<CursorStreamChunk>> {
    let resp = http
        .get(stream_url)
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .header("Accept", "text/event-stream")
        .send()
        .await
        .map_err(|e| AgentError::Model(format!("cursor stream: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(AgentError::Model(format!(
            "cursor stream HTTP {status}: {text}"
        )));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut decoder = IncrementalUtf8::new();
    let mut event_name = String::new();
    let mut data_line = String::new();
    let mut assistant_text = String::new();
    let mut result_text: Option<String> = None;
    let mut chunks = Vec::new();
    let mut last_emitted_len = 0usize;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| AgentError::Model(format!("cursor stream read: {e}")))?;
        // 逐块增量解码：多字节字符被分块劈开时不能各半变 U+FFFD。
        buf.push_str(&decoder.push(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim_end_matches('\r').to_string();
            buf.drain(..=pos);
            if line.is_empty() {
                if !event_name.is_empty() || !data_line.is_empty() {
                    process_sse_event(
                        &event_name,
                        &data_line,
                        &mut assistant_text,
                        &mut result_text,
                        &mut chunks,
                        &mut last_emitted_len,
                    );
                }
                event_name.clear();
                data_line.clear();
                continue;
            }
            if let Some(ev) = line.strip_prefix("event:") {
                event_name = ev.trim().to_string();
            } else if let Some(data) = line.strip_prefix("data:") {
                if !data_line.is_empty() {
                    data_line.push('\n');
                }
                data_line.push_str(data.trim());
            }
        }
    }
    if !event_name.is_empty() || !data_line.is_empty() {
        process_sse_event(
            &event_name,
            &data_line,
            &mut assistant_text,
            &mut result_text,
            &mut chunks,
            &mut last_emitted_len,
        );
    }

    let final_text = result_text
        .or_else(|| {
            if assistant_text.trim().is_empty() {
                None
            } else {
                Some(assistant_text)
            }
        })
        .ok_or_else(|| AgentError::Model("cursor stream ended without result text".into()))?;

    if final_text.len() > last_emitted_len {
        chunks.push(CursorStreamChunk::TextDelta(
            final_text[last_emitted_len..].to_string(),
        ));
    }
    chunks.push(CursorStreamChunk::Finished { text: final_text });
    Ok(chunks)
}

#[derive(Debug, Deserialize)]
struct CreateAgentResponse {
    agent: AgentRef,
    run: RunRef,
}

#[derive(Debug, Deserialize)]
struct AgentRef {
    id: String,
}

#[derive(Debug, Deserialize)]
struct RunRef {
    id: String,
}

#[derive(Debug, Deserialize)]
struct ResultEvent {
    text: Option<String>,
    status: Option<String>,
}

fn process_sse_event(
    event: &str,
    data: &str,
    assistant_acc: &mut String,
    result: &mut Option<String>,
    chunks: &mut Vec<CursorStreamChunk>,
    last_emitted_len: &mut usize,
) {
    match event {
        "assistant" => {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                if let Some(t) = v.get("text").and_then(|x| x.as_str()) {
                    assistant_acc.push_str(t);
                    if assistant_acc.len() > *last_emitted_len {
                        let delta = assistant_acc[*last_emitted_len..].to_string();
                        *last_emitted_len = assistant_acc.len();
                        if !delta.is_empty() {
                            chunks.push(CursorStreamChunk::TextDelta(delta));
                        }
                    }
                }
            }
        }
        "result" => {
            if let Ok(v) = serde_json::from_str::<ResultEvent>(data) {
                if let Some(t) = v.text.filter(|s| !s.trim().is_empty()) {
                    *result = Some(t);
                }
            }
        }
        "error" => {
            warn!(data, "cursor stream error event");
        }
        _ => {}
    }
}

pub fn default_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .expect("reqwest client")
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::config::CursorModelParam;
    use laji_core::ChatMessage;

    #[test]
    fn messages_to_prompt_includes_roles() {
        let msgs = vec![
            ChatMessage::system("Be concise"),
            ChatMessage::user("hello"),
        ];
        let p = messages_to_prompt(&msgs);
        assert!(p.contains("## System"));
        assert!(p.contains("## User"));
        assert!(p.contains("hello"));
    }

    #[test]
    fn normalize_cursor_model_aliases() {
        assert_eq!(normalize_cursor_model_id("auto"), "default");
        assert_eq!(normalize_cursor_model_id("composer"), "composer-2.5");
        assert_eq!(normalize_cursor_model_id("composer-2"), "composer-2.5");
        assert_eq!(normalize_cursor_model_id("composer-2.5"), "composer-2.5");
    }

    #[test]
    fn build_model_json_default_has_no_params() {
        let cfg = CursorCloudSection {
            model_id: "default".into(),
            model_params: vec![CursorModelParam {
                id: "optimize_for".into(),
                value: "balanced".into(),
            }],
            ..CursorCloudSection::default()
        };
        let model = build_model_json(&cfg, "").unwrap();
        assert_eq!(model["id"], "default");
        assert!(model.get("params").is_none());
    }

    #[test]
    fn build_model_json_includes_auto_smart_params() {
        let cfg = CursorCloudSection {
            model_id: "auto-smart".into(),
            model_params: vec![CursorModelParam {
                id: "optimize_for".into(),
                value: "balanced".into(),
            }],
            ..CursorCloudSection::default()
        };
        let model = build_model_json(&cfg, "").unwrap();
        assert_eq!(model["id"], "auto-smart");
        assert_eq!(model["params"][0]["id"], "optimize_for");
    }

    #[test]
    fn build_model_json_includes_composer_fast() {
        let cfg = CursorCloudSection {
            model_id: "composer-2.5".into(),
            composer_params: vec![CursorModelParam {
                id: "fast".into(),
                value: "true".into(),
            }],
            ..CursorCloudSection::default()
        };
        let model = build_model_json(&cfg, "").unwrap();
        assert_eq!(model["id"], "composer-2.5");
        assert_eq!(model["params"][0]["id"], "fast");
    }
}
