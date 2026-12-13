//! 开发诊断：记录每次 `ModelClient::chat_stream` 的 request / response，按会话落盘 JSONL。
//!
//! 启用条件见 [`DaemonSection::model_interaction_log_enabled`]。文件路径：
//! `{data_dir}/model-interactions/{session_root}.jsonl`（无上下文时 `_orphan.jsonl`）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures::Stream;
use laji_core::{
    current_model_log_context, model_interactions_dir, AgentResult, ChatMessage, DaemonSection,
    ModelChunk, ModelClient, ModelConfig, ModelStream, TokenUsage, ToolDefinition, ToolKind,
};
use serde::Serialize;
use serde_json::Value;
use tracing::warn;

/// 若启用则包装 `inner`；否则原样返回。
pub fn wrap_model_client_with_interaction_log(
    inner: Arc<dyn ModelClient>,
    daemon: &DaemonSection,
) -> Arc<dyn ModelClient> {
    if !daemon.model_interaction_log_enabled() {
        return inner;
    }
    Arc::new(LoggingModelClient::new(inner))
}

/// 装饰器：透传 `chat_stream` 并在流结束后 append JSONL。
pub struct LoggingModelClient {
    inner: Arc<dyn ModelClient>,
    state: Arc<LogState>,
}

struct LogState {
    lock: Mutex<()>,
    seq_by_session: Mutex<HashMap<String, u32>>,
}

impl LoggingModelClient {
    pub fn new(inner: Arc<dyn ModelClient>) -> Self {
        Self {
            inner,
            state: Arc::new(LogState {
                lock: Mutex::new(()),
                seq_by_session: Mutex::new(HashMap::new()),
            }),
        }
    }
}

#[derive(Clone, Serialize)]
struct ToolDefSnapshot {
    name: String,
    description: String,
    parameters_schema: Value,
    kind: String,
}

#[derive(Clone, Serialize)]
struct ModelConfigSnapshot {
    provider: String,
    model_id: String,
    base_url: String,
    max_output_tokens: u32,
    profile: String,
    api_key_env: String,
    api_key_required: bool,
    supports_tools: bool,
    supports_reasoning: bool,
    reasoning_budget_tokens: u32,
    max_context_tokens: u32,
    temperature: Option<f32>,
    require_tool_call: bool,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ResponseChunkSnapshot {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
    },
    /// 工具参数开始生成（完整调用尚未就绪）；用于对齐「思考收口」的时间点。
    ToolCallStreaming,
    Done {
        usage: TokenUsage,
    },
    /// 模型因 max_tokens 被厂商截断（`finish_reason=length` / `stop_reason=max_tokens`）。
    Truncated,
    Error {
        message: String,
    },
}

#[derive(Serialize)]
struct ModelInteractionRecord {
    ts_ms: i64,
    seq: u32,
    session_root: String,
    run_id: String,
    request: InteractionRequestSnapshot,
    response: InteractionResponseSnapshot,
}

#[derive(Clone, Serialize)]
struct InteractionRequestSnapshot {
    model: ModelConfigSnapshot,
    messages: Vec<ChatMessage>,
    tools: Vec<ToolDefSnapshot>,
}

#[derive(Serialize)]
struct InteractionResponseSnapshot {
    latency_ms: u64,
    chunks: Vec<ResponseChunkSnapshot>,
}

fn snapshot_model_config(config: &ModelConfig) -> ModelConfigSnapshot {
    ModelConfigSnapshot {
        provider: config.provider.clone(),
        model_id: config.model_id.clone(),
        base_url: config.base_url.clone(),
        max_output_tokens: config.max_output_tokens,
        profile: config.profile.clone(),
        api_key_env: config.api_key_env.clone(),
        api_key_required: config.api_key_required,
        supports_tools: config.supports_tools,
        supports_reasoning: config.supports_reasoning,
        reasoning_budget_tokens: config.reasoning_budget_tokens,
        max_context_tokens: config.max_context_tokens,
        temperature: config.temperature,
        require_tool_call: config.require_tool_call,
    }
}

fn snapshot_tools(tools: &[ToolDefinition]) -> Vec<ToolDefSnapshot> {
    tools
        .iter()
        .map(|t| ToolDefSnapshot {
            name: t.name.clone(),
            description: t.description.clone(),
            parameters_schema: t.parameters_schema.clone(),
            kind: match t.kind {
                ToolKind::ReadOnly => "read_only".to_string(),
                ToolKind::Write => "write".to_string(),
                ToolKind::Execute => "execute".to_string(),
            },
        })
        .collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn session_log_path(session_root: &str) -> PathBuf {
    let safe = session_root
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    let name = if safe.is_empty() {
        "_orphan".into()
    } else {
        safe
    };
    model_interactions_dir().join(format!("{name}.jsonl"))
}

fn next_seq(state: &LogState, session_root: &str) -> u32 {
    let mut map = state.seq_by_session.lock().ok();
    if let Some(ref mut m) = map {
        let e = m.entry(session_root.to_string()).or_insert(0);
        *e += 1;
        *e
    } else {
        1
    }
}

fn append_record(state: &LogState, session_root: &str, record: &ModelInteractionRecord) {
    let path = session_log_path(session_root);
    let line = match serde_json::to_string(record) {
        Ok(s) => s,
        Err(e) => {
            warn!(error = %e, "model interaction log: serialize failed");
            return;
        }
    };
    let _guard = match state.lock.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            warn!(error = %e, path = %parent.display(), "model interaction log: mkdir failed");
            return;
        }
    }
    use std::io::Write;
    match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        Ok(mut f) => {
            if let Err(e) = writeln!(f, "{line}") {
                warn!(error = %e, path = %path.display(), "model interaction log: write failed");
            }
        }
        Err(e) => {
            warn!(error = %e, path = %path.display(), "model interaction log: open failed");
        }
    }
}

fn chunk_to_snapshot(item: &AgentResult<ModelChunk>) -> ResponseChunkSnapshot {
    match item {
        Ok(ModelChunk::TextDelta(t)) => ResponseChunkSnapshot::Text { text: t.clone() },
        Ok(ModelChunk::ReasoningDelta(t)) => ResponseChunkSnapshot::Reasoning { text: t.clone() },
        Ok(ModelChunk::ReasoningSignature(_)) | Ok(ModelChunk::RedactedThinking(_)) => {
            ResponseChunkSnapshot::ToolCallStreaming
        }
        Ok(ModelChunk::ToolCall(tc)) => ResponseChunkSnapshot::ToolCall {
            id: tc.id.clone(),
            name: tc.name.clone(),
            arguments: serde_json::from_str(&tc.arguments_json)
                .unwrap_or(Value::String(tc.arguments_json.clone())),
        },
        Ok(ModelChunk::ToolCallStreaming { .. }) => ResponseChunkSnapshot::ToolCallStreaming,
        Ok(ModelChunk::Done { usage }) => ResponseChunkSnapshot::Done {
            usage: usage.clone(),
        },
        Ok(ModelChunk::Truncated) => ResponseChunkSnapshot::Truncated,
        Err(e) => ResponseChunkSnapshot::Error {
            message: e.to_string(),
        },
    }
}

struct LoggingStream {
    inner: ModelStream,
    started: Instant,
    session_root: String,
    run_id: String,
    seq: u32,
    request: InteractionRequestSnapshot,
    chunks: Vec<ResponseChunkSnapshot>,
    state: Arc<LogState>,
    finished: bool,
}

impl LoggingStream {
    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        let record = ModelInteractionRecord {
            ts_ms: now_ms(),
            seq: self.seq,
            session_root: self.session_root.clone(),
            run_id: self.run_id.clone(),
            request: self.request.clone(),
            response: InteractionResponseSnapshot {
                latency_ms: self.started.elapsed().as_millis() as u64,
                chunks: std::mem::take(&mut self.chunks),
            },
        };
        append_record(&self.state, &self.session_root, &record);
    }
}

impl Stream for LoggingStream {
    type Item = AgentResult<ModelChunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(item)) => {
                self.chunks.push(chunk_to_snapshot(&item));
                if matches!(item, Ok(ModelChunk::Done { .. }) | Err(_)) {
                    self.finish();
                }
                Poll::Ready(Some(item))
            }
            Poll::Ready(None) => {
                self.finish();
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for LoggingStream {
    fn drop(&mut self) {
        if !self.chunks.is_empty() {
            self.finish();
        }
    }
}

#[async_trait]
impl ModelClient for LoggingModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        let (session_root, run_id) = current_model_log_context()
            .map(|c| (c.session_root, c.run_id))
            .unwrap_or_else(|| ("_orphan".into(), "_orphan".into()));
        let seq = next_seq(&self.state, &session_root);
        let request = InteractionRequestSnapshot {
            model: snapshot_model_config(config),
            messages: messages.to_vec(),
            tools: snapshot_tools(tools),
        };
        let started = Instant::now();

        match self.inner.chat_stream(messages, tools, config).await {
            Ok(inner) => Ok(Box::pin(LoggingStream {
                inner,
                started,
                session_root,
                run_id,
                seq,
                request,
                chunks: Vec::new(),
                state: self.state.clone(),
                finished: false,
            })),
            Err(e) => {
                let record = ModelInteractionRecord {
                    ts_ms: now_ms(),
                    seq,
                    session_root: session_root.clone(),
                    run_id,
                    request,
                    response: InteractionResponseSnapshot {
                        latency_ms: started.elapsed().as_millis() as u64,
                        chunks: vec![ResponseChunkSnapshot::Error {
                            message: e.to_string(),
                        }],
                    },
                };
                append_record(&self.state, &session_root, &record);
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use async_trait::async_trait;
    use futures::StreamExt;
    use laji_core::{ModelLogContext, Role, MODEL_LOG_CTX};

    use super::*;
    use crate::mock_model::{MockModelClient, MockStep};

    #[tokio::test]
    async fn logs_request_and_response_per_session() {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("LAJI_DATA_DIR", dir.path());

        let mock = Arc::new(MockModelClient::new(vec![vec![MockStep::Text(
            "pong".into(),
        )]]));
        let logger = LoggingModelClient::new(mock);
        let cfg = ModelConfig::direct("openai_compatible", "test", "");
        let ctx = ModelLogContext {
            session_root: "sess-abc".into(),
            run_id: "run-1".into(),
        };

        MODEL_LOG_CTX
            .scope(ctx, async {
                let mut stream = logger
                    .chat_stream(
                        &[ChatMessage {
                            role: Role::User,
                            content: "ping".into(),
                            parts: Vec::new(),
                            tool_calls: None,
                            tool_call_id: None,
                            tool_batch_after_seq: None,
                            reasoning_content: None,
                            reasoning_signature: None,
                            redacted_thinking: Vec::new(),
                        }],
                        &[],
                        &cfg,
                    )
                    .await
                    .unwrap();
                while let Some(chunk) = stream.next().await {
                    chunk.unwrap();
                }
            })
            .await;

        let path = session_log_path("sess-abc");
        let text = std::fs::read_to_string(path).unwrap();
        assert!(text.contains("\"session_root\":\"sess-abc\""));
        assert!(text.contains("\"run_id\":\"run-1\""));
        assert!(text.contains("ping"));
        assert!(text.contains("pong"));

        std::env::remove_var("LAJI_DATA_DIR");
    }

    struct CountingClient {
        calls: AtomicU32,
    }

    #[async_trait]
    impl ModelClient for CountingClient {
        async fn chat_stream(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolDefinition],
            _config: &ModelConfig,
        ) -> AgentResult<ModelStream> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(Box::pin(futures::stream::iter(vec![Ok(
                ModelChunk::Done {
                    usage: TokenUsage::default(),
                },
            )])))
        }
    }

    #[test]
    fn wrap_respects_daemon_toggle() {
        // `LAJI_MODEL_INTERACTION_LOG` 优先于 config，而该 env 在开发机上常被置为 1；
        // 先保存并清空，既让断言不受宿主 env 影响，也避免污染同进程内的其它测试。
        let saved = std::env::var("LAJI_MODEL_INTERACTION_LOG").ok();
        std::env::remove_var("LAJI_MODEL_INTERACTION_LOG");

        let inner = Arc::new(CountingClient {
            calls: AtomicU32::new(0),
        }) as Arc<dyn ModelClient>;
        let off = DaemonSection {
            model_interaction_log: false,
            ..DaemonSection::default()
        };
        let wrapped = wrap_model_client_with_interaction_log(inner.clone(), &off);
        assert!(Arc::ptr_eq(&wrapped, &inner));

        std::env::set_var("LAJI_MODEL_INTERACTION_LOG", "1");
        let on = DaemonSection {
            model_interaction_log: false,
            ..DaemonSection::default()
        };
        let inner2 = inner.clone();
        let wrapped_on = wrap_model_client_with_interaction_log(inner, &on);
        assert!(!Arc::ptr_eq(&wrapped_on, &inner2));

        match saved {
            Some(v) => std::env::set_var("LAJI_MODEL_INTERACTION_LOG", v),
            None => std::env::remove_var("LAJI_MODEL_INTERACTION_LOG"),
        }
    }
}
