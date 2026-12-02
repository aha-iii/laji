//! 响应缓存（`[model.cache]`）：`ModelClient` 装饰器。
//!
//! 只缓存**无工具且 `temperature = Some(0.0)`** 的请求——这是唯一能把「同样的输入」视为
//! 「同样的输出」的情形；带工具的轮次输出依赖工具结果，非零温度则本就不确定。
//! 实际命中的场景是对话压缩的摘要调用与纯问答型 Run。
//!
//! 键 = sha256(profile | provider | model_id | messages JSON)；值 = 最终文本。含 tool call 的
//! 响应不写入。命中时返回 `TextDelta(text)` + `Done{usage.cached = true}`，Loop 据此把
//! `RunMetrics.cached` 置真并把该次调用的 token / 成本记 0。
//! 缓存表 `model_cache` 在 `state.db`（迁移 `006_usage.sql`），过期条目在写入时顺带清理。

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use async_trait::async_trait;
use futures::Stream;
use laji_core::{
    AgentResult, ChatMessage, ModelChunk, ModelClient, ModelConfig, ModelStream, SessionStore,
    TokenUsage, ToolDefinition,
};
use sha2::{Digest, Sha256};
use tracing::{debug, warn};

pub struct CachedModelClient {
    inner: Arc<dyn ModelClient>,
    store: Arc<dyn SessionStore>,
    ttl: Duration,
}

impl CachedModelClient {
    pub fn new(inner: Arc<dyn ModelClient>, store: Arc<dyn SessionStore>, ttl: Duration) -> Self {
        Self { inner, store, ttl }
    }

    /// 是否满足缓存条件：无工具、温度为 0。
    pub fn cacheable(tools: &[ToolDefinition], config: &ModelConfig) -> bool {
        tools.is_empty() && config.temperature == Some(0.0)
    }

    pub fn cache_key(messages: &[ChatMessage], config: &ModelConfig) -> String {
        let mut h = Sha256::new();
        h.update(config.profile.as_bytes());
        h.update(b"|");
        h.update(config.provider.as_bytes());
        h.update(b"|");
        h.update(config.model_id.as_bytes());
        h.update(b"|");
        // ChatMessage 的 serde 表示稳定（字段名一经发布不改），直接哈希 JSON。
        h.update(
            serde_json::to_string(messages)
                .unwrap_or_default()
                .as_bytes(),
        );
        h.finalize().iter().map(|b| format!("{b:02x}")).collect()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[async_trait]
impl ModelClient for CachedModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        if !Self::cacheable(tools, config) {
            return self.inner.chat_stream(messages, tools, config).await;
        }
        let key = Self::cache_key(messages, config);
        match self.store.model_cache_get(&key, now_ms()) {
            Ok(Some(text)) => {
                debug!(model = %config.label(), "model response served from cache");
                let chunks = vec![
                    Ok(ModelChunk::TextDelta(text)),
                    Ok(ModelChunk::Done {
                        usage: TokenUsage {
                            cached: true,
                            ..TokenUsage::default()
                        },
                    }),
                ];
                return Ok(Box::pin(futures::stream::iter(chunks)));
            }
            Ok(None) => {}
            // 缓存故障不应阻断模型调用：记日志后按未命中处理。
            Err(e) => warn!(error = %e, "model cache lookup failed; bypassing"),
        }
        let inner = self.inner.chat_stream(messages, tools, config).await?;
        Ok(Box::pin(CachingStream {
            inner,
            text: String::new(),
            has_tool_call: false,
            store: Some((self.store.clone(), key, config.profile.clone(), self.ttl)),
        }))
    }
}

/// 透传上游流，在 `Done` 处把纯文本响应写入缓存。
struct CachingStream {
    inner: ModelStream,
    text: String,
    has_tool_call: bool,
    /// `Some` 直到写入一次；`(store, key, profile, ttl)`。
    store: Option<(Arc<dyn SessionStore>, String, String, Duration)>,
}

impl Stream for CachingStream {
    type Item = AgentResult<ModelChunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let item = match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(v) => v,
            Poll::Pending => return Poll::Pending,
        };
        match &item {
            Some(Ok(ModelChunk::TextDelta(t))) => self.text.push_str(t),
            Some(Ok(ModelChunk::ToolCall(_))) => self.has_tool_call = true,
            Some(Ok(ModelChunk::Done { .. })) => {
                if let Some((store, key, profile, ttl)) = self.store.take() {
                    if !self.has_tool_call && !self.text.trim().is_empty() {
                        let now = now_ms();
                        let expires = now + ttl.as_millis() as i64;
                        if let Err(e) =
                            store.model_cache_put(&key, &profile, &self.text, now, expires)
                        {
                            warn!(error = %e, "model cache write failed");
                        }
                    }
                }
            }
            _ => {}
        }
        Poll::Ready(item)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock_model::{MockModelClient, MockStep};
    use futures::StreamExt;
    use laji_store::SqliteStore;

    fn setup(script: Vec<Vec<MockStep>>) -> (CachedModelClient, Arc<MockModelClient>) {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        store.migrate().unwrap();
        let mock = Arc::new(MockModelClient::new(script));
        (
            CachedModelClient::new(
                mock.clone() as Arc<dyn ModelClient>,
                store as Arc<dyn SessionStore>,
                Duration::from_secs(60),
            ),
            mock,
        )
    }

    async fn collect(s: ModelStream) -> Vec<ModelChunk> {
        s.map(|c| c.unwrap()).collect().await
    }

    fn cfg(temp: Option<f32>) -> ModelConfig {
        ModelConfig {
            temperature: temp,
            profile: "p".into(),
            ..ModelConfig::direct("mock", "mock", "")
        }
    }

    #[tokio::test]
    async fn caches_only_tool_free_zero_temperature_text_responses() {
        let (client, mock) = setup(vec![
            vec![MockStep::Text("first".into())],
            vec![MockStep::Text("changed".into())],
        ]);
        let msgs = vec![ChatMessage::user("q")];
        let a = collect(
            client
                .chat_stream(&msgs, &[], &cfg(Some(0.0)))
                .await
                .unwrap(),
        )
        .await;
        assert!(matches!(&a[0], ModelChunk::TextDelta(t) if t == "first"));
        // 第二次同样的请求命中缓存：mock 未被再次调用，Done 标记 cached。
        let b = collect(
            client
                .chat_stream(&msgs, &[], &cfg(Some(0.0)))
                .await
                .unwrap(),
        )
        .await;
        assert!(matches!(&b[0], ModelChunk::TextDelta(t) if t == "first"));
        assert!(
            matches!(&b[1], ModelChunk::Done { usage } if usage.cached && usage.input_tokens == 0)
        );
        assert_eq!(mock.seen.lock().unwrap().len(), 1);
        // 不同 profile / 消息 → 未命中。
        let other = vec![ChatMessage::user("other")];
        let c = collect(
            client
                .chat_stream(&other, &[], &cfg(Some(0.0)))
                .await
                .unwrap(),
        )
        .await;
        assert!(matches!(&c[0], ModelChunk::TextDelta(t) if t == "changed"));
        assert_eq!(mock.seen.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn bypasses_cache_with_tools_or_non_zero_temperature_and_skips_tool_call_responses() {
        let tool = ToolDefinition {
            name: "t".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        };
        assert!(!CachedModelClient::cacheable(
            std::slice::from_ref(&tool),
            &cfg(Some(0.0))
        ));
        assert!(!CachedModelClient::cacheable(&[], &cfg(None)));
        assert!(!CachedModelClient::cacheable(&[], &cfg(Some(0.7))));
        assert!(CachedModelClient::cacheable(&[], &cfg(Some(0.0))));

        let (client, mock) = setup(vec![
            vec![MockStep::ToolCall {
                id: "c".into(),
                name: "t".into(),
                args: serde_json::json!({}),
            }],
            vec![MockStep::Text("second call".into())],
        ]);
        let msgs = vec![ChatMessage::user("q")];
        let _ = collect(
            client
                .chat_stream(&msgs, &[], &cfg(Some(0.0)))
                .await
                .unwrap(),
        )
        .await;
        // 上一次响应含 tool call → 未写入；再请求仍到达 mock。
        let b = collect(
            client
                .chat_stream(&msgs, &[], &cfg(Some(0.0)))
                .await
                .unwrap(),
        )
        .await;
        assert!(matches!(&b[0], ModelChunk::TextDelta(t) if t == "second call"));
        assert_eq!(mock.seen.lock().unwrap().len(), 2);
    }
}
