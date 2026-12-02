//! Cursor Cloud Agents API 作为 [`ModelClient`]：Ask/Auto 等模式下直接对话（非 Plan 外包）。

use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{
    config::CursorCloudSection, AgentError, AgentResult, ChatMessage, ModelChunk, ModelClient,
    ModelConfig, ModelStream, TokenUsage, ToolDefinition,
};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tracing::warn;

use crate::cursor_cloud::{
    create_run, messages_to_prompt, resolve_api_key, stream_run_chunks, CursorStreamChunk,
};
use crate::estimate_tokens;

#[derive(Debug, Clone)]
pub struct CursorCloudModelClient {
    cfg: CursorCloudSection,
    http: reqwest::Client,
}

impl CursorCloudModelClient {
    pub fn new(cfg: CursorCloudSection) -> Self {
        Self {
            cfg,
            http: crate::cursor_cloud::default_http_client(),
        }
    }
}

#[async_trait]
impl ModelClient for CursorCloudModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        if config.provider != "cursor" {
            return Err(AgentError::Model(format!(
                "cursor model client: unexpected provider {:?}",
                config.provider
            )));
        }
        if !tools.is_empty() && config.supports_tools {
            warn!(
                tool_count = tools.len(),
                "cursor model: local tools are not forwarded to Cloud Agents; answer will be text-only"
            );
        }

        let api_key = resolve_api_key(&self.cfg, &config.api_key_env)?;
        let prompt = messages_to_prompt(messages);
        let created = create_run(
            &self.http,
            &self.cfg,
            &api_key,
            &config.model_id,
            &config.base_url,
            &prompt,
        )
        .await?;

        let input_chars: usize = messages.iter().map(|m| m.content.len()).sum();
        let input_tokens = estimate_tokens(input_chars);

        let (tx, rx) = mpsc::channel(32);
        let http = self.http.clone();
        let stream_url = created.stream_url;
        let api_key = api_key.clone();

        tokio::spawn(async move {
            let send = |chunk: AgentResult<ModelChunk>| async { tx.send(chunk).await.is_ok() };

            match stream_run_chunks(&http, &stream_url, &api_key).await {
                Ok(raw) => {
                    for item in raw {
                        match item {
                            CursorStreamChunk::TextDelta(delta) => {
                                if !send(Ok(ModelChunk::TextDelta(delta))).await {
                                    return;
                                }
                            }
                            CursorStreamChunk::Finished { text } => {
                                let _ = send(Ok(ModelChunk::Done {
                                    usage: TokenUsage {
                                        input_tokens,
                                        output_tokens: estimate_tokens(text.chars().count()),
                                        estimated: true,
                                        ..TokenUsage::default()
                                    },
                                }))
                                .await;
                                return;
                            }
                        }
                    }
                    let _ = send(Err(AgentError::Model(
                        "cursor stream ended without Done".into(),
                    )))
                    .await;
                }
                Err(e) => {
                    let _ = send(Err(e)).await;
                }
            }
        });

        Ok(Box::pin(ReceiverStream::new(rx)))
    }
}

/// 按 `provider` 在 HTTP 与 Cursor Cloud 之间路由。
pub struct RoutingModelClient {
    http: super::HttpModelClient,
    cursor: CursorCloudModelClient,
}

impl RoutingModelClient {
    pub fn new(cfg: &laji_core::ModelSection) -> Self {
        let retry = cfg.routing.retry_classes().unwrap_or_default();
        Self {
            http: super::HttpModelClient::with_retry_classes(retry),
            cursor: CursorCloudModelClient::new(cfg.cursor.clone()),
        }
    }
}

#[async_trait]
impl ModelClient for RoutingModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        if config.provider == "cursor" {
            self.cursor.chat_stream(messages, tools, config).await
        } else {
            self.http.chat_stream(messages, tools, config).await
        }
    }
}

pub fn build_model_client(cfg: &laji_core::ModelSection) -> Arc<dyn ModelClient> {
    Arc::new(RoutingModelClient::new(cfg))
}
