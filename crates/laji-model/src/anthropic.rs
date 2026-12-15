//! Anthropic Messages API 适配。
//!
//! 与统一 `ChatMessage` 的映射：
//!
//! | ChatMessage | Anthropic |
//! |-------------|-----------|
//! | system | 顶层 `system`（带 `cache_control`） |
//! | assistant + tool_calls | `content: [text?, tool_use{id,name,input}...]` |
//! | tool（连续多条） | 合并为一条 `user`，`content: [tool_result...]` |
//!
//! 不这样映射会触发 400：`tool_result` 引用的 `tool_use_id` 必须出现在紧邻的
//! assistant 消息里，且同一轮多个 tool_result 必须在同一条 user 消息中。
//!
//! Prompt cache：给 `system`、最后一个 tool 定义与对话末段标记缓存断点。
//! `[Context]` 按消息顺序发送，避免在继承历史前插入每个 Run 变化的数据。
//!
//! 推理：启用 extended thinking 的模型会先发 `content_block_start{type:"thinking"}` 与
//! `thinking_delta` 分片，再发 text / tool_use 块。thinking 分片映射为
//! `ModelChunk::ReasoningDelta`；`signature_delta` 与 `redacted_thinking` 只是校验载荷，丢弃。
//! `ModelConfig.supports_reasoning && reasoning_budget_tokens > 0` 时发送
//! `thinking = {type: enabled, budget_tokens}`；Anthropic 要求 `max_tokens > budget_tokens`，
//! 不满足时把 max_tokens 抬到 budget + [`DEFAULT_MAX_TOKENS`]，且不发送 temperature（API 拒绝二者同时出现）。
//!
//! usage：`cache_read_input_tokens` 计入 `input_tokens` 并单独填 `cache_read_tokens`。
//!
//! SSE 解析在 [`SseParser`] 中，与网络层分离，便于用 fixture 做单测。

use futures::StreamExt;
use laji_core::{
    AgentError, ChatMessage, ModelChunk, ModelConfig, ModelStream, ModelToolCall, Role, TokenUsage,
    ToolDefinition, DYNAMIC_CONTEXT_PREFIX,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::ReceiverStream;

use crate::cache_trace::CachePrefixTrace;
use crate::content_parts::{anthropic_message_content, MaterializedImages};
use crate::names::wire_names_for_config;
use crate::retry::{http_error, ProviderError};
use crate::utf8_stream::IncrementalUtf8;
use crate::WireNames;

/// 未指定 budget 时的输出上限；Anthropic 要求必填。
const DEFAULT_MAX_TOKENS: u32 = 8192;

pub async fn stream(
    http: &Client,
    api_key: Option<&str>,
    messages: &[ChatMessage],
    tools: &[ToolDefinition],
    config: &ModelConfig,
) -> Result<ModelStream, ProviderError> {
    let base = if config.base_url.is_empty() {
        "https://api.anthropic.com".to_string()
    } else {
        config.base_url.trim_end_matches('/').to_string()
    };
    let url = format!("{base}/v1/messages");

    let names = wire_names_for_config(config, tools);
    let (static_system, mut anthropic_messages) = convert_messages(messages, &names);
    attach_history_cache_breakpoint(&mut anthropic_messages);

    let mut tool_specs: Vec<serde_json::Value> = tools
        .iter()
        .map(|t| {
            json!({
                "name": names.wire(&t.name),
                "description": t.description,
                "input_schema": t.parameters_schema,
            })
        })
        .collect();
    if let Some(last) = tool_specs.last_mut() {
        last["cache_control"] = json!({ "type": "ephemeral" });
    }

    let max_tokens = request_max_tokens(config);
    let mut body = json!({
        "model": config.model_id,
        "max_tokens": max_tokens,
        "messages": anthropic_messages,
        "stream": true,
    });
    if !static_system.is_empty() {
        body["system"] = json!([{
            "type": "text",
            "text": static_system,
            "cache_control": { "type": "ephemeral" }
        }]);
    }
    if !tool_specs.is_empty() {
        body["tools"] = json!(tool_specs);
    }
    if let Some(budget) = effective_thinking_budget(config, max_tokens) {
        body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
    } else if let Some(t) = config.temperature {
        body["temperature"] = json!(t);
    }

    let cache_trace = CachePrefixTrace::configured(&body, config);
    let mut req = http.post(&url).header("anthropic-version", "2023-06-01");
    if let Some(key) = api_key {
        req = req.header("x-api-key", key);
    }
    for (name, value) in &config.extra_headers {
        req = req.header(name, value);
    }
    let resp = req
        .json(&body)
        .send()
        .await
        .map_err(|e| ProviderError::Transport(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }

    let (tx, rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move {
        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut decoder = IncrementalUtf8::new();
        let mut parser = SseParser::new(names);
        parser.cache_trace = cache_trace;

        while let Some(item) = stream.next().await {
            let chunk = match item {
                Ok(b) => b,
                // 与 openai 侧同义：连接被对端掐断，带 `stream_cut:` 前缀上报，
                // 由 Loop 决定续写还是重发（厂商 error 事件仍走下面的 provider error 分支）。
                Err(e) => {
                    let _ = tx
                        .send(Err(AgentError::Model(format!(
                            "{}{e}",
                            laji_core::STREAM_CUT_PREFIX
                        ))))
                        .await;
                    return;
                }
            };
            // 逐块增量解码：多字节字符被分块劈开时不能各半变 U+FFFD。
            buf.push_str(&decoder.push(&chunk));
            while let Some(pos) = buf.find('\n') {
                let line: String = buf.drain(..=pos).collect();
                let step = parser.feed_line(&line);
                for out in step.chunks {
                    if tx.send(out).await.is_err() {
                        return;
                    }
                }
                if step.finished {
                    return;
                }
            }
        }
        let _ = tx.send(Ok(parser.done())).await;
    });

    Ok(Box::pin(ReceiverStream::new(rx)))
}

/// Anthropic extended thinking 最低 budget_tokens。
const MIN_THINKING_BUDGET: u32 = 1024;

/// thinking 预算：仅 `supports_reasoning` 的 profile 且预算 > 0。
fn thinking_budget(config: &ModelConfig) -> Option<u32> {
    (config.supports_reasoning && config.reasoning_budget_tokens > 0)
        .then_some(config.reasoning_budget_tokens)
}

/// 在 `max_tokens` 已受模型输出天花板限制后，确保 `budget_tokens < max_tokens`
/// 且不低于 Anthropic 最小预算（1024），避免输出上限被 clamp 后触发 400。
fn effective_thinking_budget(config: &ModelConfig, max_tokens: u32) -> Option<u32> {
    let budget = thinking_budget(config)?;
    let clamped = budget.min(max_tokens.saturating_sub(MIN_THINKING_BUDGET));
    (clamped >= MIN_THINKING_BUDGET).then_some(clamped)
}

/// Advance the cache through the latest exchange, with a second breakpoint before a new
/// Run's context near the tail. Together with system and tools this uses at most four.
fn attach_history_cache_breakpoint(messages: &mut [Value]) {
    let Some((last, history)) = messages.split_last_mut() else {
        return;
    };
    let is_context = |message: &Value| {
        message["role"] == "user"
            && message["content"][0]["text"]
                .as_str()
                .is_some_and(|text| text.starts_with(DYNAMIC_CONTEXT_PREFIX))
    };
    let before_context = if is_context(last) {
        history.len().checked_sub(1)
    } else if history.last().is_some_and(is_context) {
        history.len().checked_sub(2)
    } else {
        None
    };
    let previous_request = || {
        // Anthropic only searches a limited number of blocks before each breakpoint.
        // A wide tool batch can move the trailing marker beyond the prior cache write.
        let assistant = history.iter().rposition(|message| message["role"] == "assistant")?;
        let new_blocks = history[assistant..].iter().chain(std::iter::once(&*last))
            .map(|message| message["content"].as_array().map_or(0, Vec::len))
            .sum::<usize>();
        (new_blocks >= 20).then(|| assistant.checked_sub(1)).flatten()
    };
    if let Some(index) = before_context.or_else(previous_request) {
        mark_message_end(&mut history[index]);
    }
    mark_message_end(last);
}

fn mark_message_end(message: &mut Value) {
    let Some(blocks) = message["content"].as_array_mut() else {
        return;
    };
    // Anthropic does not allow breakpoints on thinking blocks.
    if let Some(block) = blocks.iter_mut().rev().find(|block| {
        !matches!(block["type"].as_str(), Some("thinking" | "redacted_thinking"))
    }) {
        block["cache_control"] = json!({ "type": "ephemeral" });
    }
}

/// `max_tokens`：Run 预算或默认值；开启 thinking 时必须严格大于 budget_tokens。
///
/// 最后压一道[内置上限表](crate::model_limits)的天花板：预算配到超过模型真实输出上限时
/// 厂商会 400，而 400 不重试。表里查不到可信值时保持原值。
fn request_max_tokens(config: &ModelConfig) -> u32 {
    let base = if config.max_output_tokens > 0 {
        config.max_output_tokens
    } else {
        DEFAULT_MAX_TOKENS
    };
    let requested = match thinking_budget(config) {
        Some(budget) if base <= budget => budget + DEFAULT_MAX_TOKENS,
        _ => base,
    };
    match crate::model_limits::output_ceiling(&config.model_id) {
        Some(ceiling) => requested.min(ceiling),
        None => requested,
    }
}

/// 一行 SSE 产出的 chunk；`finished` 表示流已终结（`message_stop` 或 provider 错误）。
#[derive(Debug, Default)]
pub(crate) struct SseStep {
    pub chunks: Vec<laji_core::AgentResult<ModelChunk>>,
    pub finished: bool,
}

/// Messages API SSE 的增量解析器：跟踪当前 content block（tool_use 累积 partial_json），
/// 汇总 usage。
pub(crate) struct SseParser {
    names: WireNames,
    /// 进行中的 tool_use 块：(id, 内部工具名, 已累积的 JSON 参数)。
    current_tool: Option<(String, String, String)>,
    usage: TokenUsage,
    cache_trace: Option<CachePrefixTrace>,
    /// true = `message_delta.stop_reason = "max_tokens"`：本轮输出被厂商截断。
    truncated: bool,
}

impl SseParser {
    pub(crate) fn new(names: WireNames) -> Self {
        Self {
            names,
            current_tool: None,
            usage: TokenUsage::default(),
            cache_trace: None,
            truncated: false,
        }
    }

    /// 喂入一行；`event:` 行与空行被忽略，事件类型取 `data` JSON 内的 `type`。
    pub(crate) fn feed_line(&mut self, line: &str) -> SseStep {
        let mut step = SseStep::default();
        let line = line.trim();
        let Some(data) = line.strip_prefix("data:") else {
            return step;
        };
        let Ok(ev) = serde_json::from_str::<AnthropicEvent>(data.trim()) else {
            return step;
        };
        match ev.event_type.as_str() {
            "message_start" => {
                if let Some(u) = ev.message.and_then(|m| m.usage) {
                    let cache_read = u.cache_read_input_tokens.unwrap_or(0);
                    self.usage.input_tokens = u.input_tokens.unwrap_or(0)
                        + cache_read
                        + u.cache_creation_input_tokens.unwrap_or(0);
                    self.usage.cache_read_tokens = cache_read;
                    self.usage.cache_read_reported = u.cache_read_input_tokens.is_some();
                }
            }
            "content_block_start" => {
                if let Some(cb) = ev.content_block {
                    if cb.block_type == "tool_use" {
                        // 块开始 = 参数开始落（`input_json_delta` 紧随）。完整参数要到
                        // `content_block_stop` 才交出去，这中间可能很长（整份文件正文）。
                        // 带上工具名与 id：客户端据此在参数生成完前就把工具行立到时间线上。
                        step.chunks.push(Ok(ModelChunk::ToolCallStreaming {
                            tool_name: cb.name.as_deref().map(|n| self.names.internal(n)),
                            call_id: cb.id.clone().filter(|id| !id.is_empty()),
                        }));
                        self.current_tool = Some((
                            cb.id.unwrap_or_default(),
                            self.names.internal(&cb.name.unwrap_or_default()),
                            String::new(),
                        ));
                    } else if cb.block_type == "redacted_thinking" {
                        if let Some(data) = cb.data.filter(|d| !d.is_empty()) {
                            step.chunks.push(Ok(ModelChunk::RedactedThinking(data)));
                        }
                    }
                }
            }
            "content_block_delta" => {
                if let Some(delta) = ev.delta {
                    // 按 delta.type 分流；缺 type 的旧格式按字段存在性判断。
                    if let Some(text) = delta.text {
                        if !text.is_empty() {
                            step.chunks.push(Ok(ModelChunk::TextDelta(text)));
                        }
                    }
                    if let Some(thinking) = delta.thinking {
                        if !thinking.is_empty() {
                            step.chunks.push(Ok(ModelChunk::ReasoningDelta(thinking)));
                        }
                    }
                    if let Some(sig) = delta.signature {
                        if !sig.is_empty() {
                            step.chunks.push(Ok(ModelChunk::ReasoningSignature(sig)));
                        }
                    }
                    if let Some(partial) = delta.partial_json {
                        if let Some((_, _, args)) = self.current_tool.as_mut() {
                            args.push_str(&partial);
                        }
                    }
                }
            }
            "content_block_stop" => {
                if let Some((id, name, args)) = self.current_tool.take() {
                    let args = if args.trim().is_empty() {
                        "{}".into()
                    } else {
                        args
                    };
                    step.chunks.push(Ok(ModelChunk::ToolCall(ModelToolCall {
                        id,
                        name,
                        arguments_json: args,
                    })));
                }
            }
            "message_delta" => {
                if let Some(d) = ev.delta {
                    if d.stop_reason.as_deref() == Some("max_tokens") {
                        self.truncated = true;
                    }
                }
                if let Some(u) = ev.usage {
                    if let Some(o) = u.output_tokens {
                        self.usage.output_tokens = o;
                    }
                }
            }
            "error" => {
                let msg = ev
                    .error
                    .and_then(|e| e.message)
                    .unwrap_or_else(|| "unknown".into());
                step.chunks.push(Err(AgentError::Model(format!(
                    "provider error mid-stream: {msg}"
                ))));
                step.finished = true;
            }
            "message_stop" => {
                // 截断：先告知 Loop 本轮不完整，再收口。
                if self.truncated {
                    step.chunks.push(Ok(ModelChunk::Truncated));
                }
                step.chunks.push(Ok(self.done()));
                step.finished = true;
            }
            _ => {}
        }
        step
    }

    pub(crate) fn done(&mut self) -> ModelChunk {
        if let Some(trace) = self.cache_trace.take() {
            trace.log(&self.usage);
        }
        ModelChunk::Done {
            usage: self.usage.clone(),
        }
    }
}

/// 返回 (system 文本, messages)。见模块文档的映射表。
fn convert_messages(messages: &[ChatMessage], names: &WireNames) -> (String, Vec<Value>) {
    let mut static_system = String::new();
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut pending_tool_results: Vec<serde_json::Value> = Vec::new();

    let flush_tools = |pending: &mut Vec<serde_json::Value>, out: &mut Vec<serde_json::Value>| {
        if !pending.is_empty() {
            out.push(json!({ "role": "user", "content": std::mem::take(pending) }));
        }
    };

    for m in messages {
        match m.role {
            Role::System => {
                if !static_system.is_empty() {
                    static_system.push_str("\n\n");
                }
                static_system.push_str(&m.content);
            }
            Role::Tool => {
                pending_tool_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": m.tool_call_id.clone().unwrap_or_default(),
                    "content": m.content,
                }));
            }
            Role::User => {
                flush_tools(&mut pending_tool_results, &mut out);
                // Use the same block representation whether or not this message ends a
                // request. Advancing the breakpoint should only change cache metadata.
                let content = match anthropic_message_content(m, &MaterializedImages::default()) {
                    Value::String(text) => json!([{ "type": "text", "text": text }]),
                    content => content,
                };
                out.push(json!({
                    "role": "user",
                    "content": content,
                }));
            }
            Role::Assistant => {
                flush_tools(&mut pending_tool_results, &mut out);
                let mut blocks: Vec<serde_json::Value> = Vec::new();
                // Anthropic extended thinking：必须原样在 text/tool_use 之前回传 thinking(+signature)
                // 与 redacted_thinking 块，否则多轮 tool_use 会报 400。
                if let (Some(thinking), Some(sig)) = (
                    m.reasoning_content.as_deref().filter(|s| !s.is_empty()),
                    m.reasoning_signature.as_deref().filter(|s| !s.is_empty()),
                ) {
                    blocks.push(json!({
                        "type": "thinking",
                        "thinking": thinking,
                        "signature": sig,
                    }));
                }
                for redacted in &m.redacted_thinking {
                    if !redacted.is_empty() {
                        blocks.push(json!({
                            "type": "redacted_thinking",
                            "data": redacted,
                        }));
                    }
                }
                if !m.content.trim().is_empty() {
                    blocks.push(json!({ "type": "text", "text": m.content }));
                }
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        let input: serde_json::Value =
                            serde_json::from_str(&tc.arguments_json).unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": tc.id,
                            "name": names.wire(&tc.name),
                            "input": input,
                        }));
                    }
                }
                if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": "(no output)" }));
                }
                out.push(json!({ "role": "assistant", "content": blocks }));
            }
        }
    }
    flush_tools(&mut pending_tool_results, &mut out);
    (static_system, out)
}

#[derive(Debug, Deserialize)]
struct AnthropicEvent {
    #[serde(rename = "type")]
    event_type: String,
    delta: Option<AnthropicDelta>,
    content_block: Option<ContentBlock>,
    usage: Option<AnthropicUsage>,
    message: Option<MessageStart>,
    error: Option<AnthropicError>,
}

#[derive(Debug, Deserialize)]
struct MessageStart {
    usage: Option<AnthropicUsage>,
}

#[derive(Debug, Deserialize)]
struct AnthropicError {
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AnthropicDelta {
    text: Option<String>,
    /// `thinking_delta` 的正文。
    thinking: Option<String>,
    /// `signature_delta` 的校验签名（随 `thinking` 块原样回传）。
    signature: Option<String>,
    partial_json: Option<String>,
    /// `message_delta` 携带的停止原因：`end_turn` / `tool_use` / `max_tokens` 等。
    #[serde(default)]
    stop_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ContentBlock {
    #[serde(rename = "type")]
    block_type: String,
    id: Option<String>,
    name: Option<String>,
    /// `redacted_thinking` 块的不透明载荷。
    data: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AnthropicUsage {
    input_tokens: Option<u32>,
    output_tokens: Option<u32>,
    cache_read_input_tokens: Option<u32>,
    cache_creation_input_tokens: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolCallRecord;

    #[test]
    fn assistant_tool_calls_become_tool_use_and_results_merge() {
        let msgs = vec![
            ChatMessage::system("sys"),
            ChatMessage::user("do it"),
            ChatMessage::assistant_with_tools(
                "",
                vec![
                    ToolCallRecord {
                        id: "t1".into(),
                        name: "builtin:read_file".into(),
                        arguments_json: r#"{"path":"a"}"#.into(),
                    },
                    ToolCallRecord {
                        id: "t2".into(),
                        name: "builtin:grep".into(),
                        arguments_json: r#"{"pattern":"x"}"#.into(),
                    },
                ],
            ),
            ChatMessage::tool_result("t1", "A"),
            ChatMessage::tool_result("t2", "B"),
            ChatMessage::assistant("done"),
        ];
        let (static_system, out) = convert_messages(&msgs, &WireNames::default());
        assert_eq!(static_system, "sys");
        assert_eq!(out.len(), 4, "{out:#?}");
        assert_eq!(out[1]["role"], "assistant");
        assert_eq!(out[1]["content"][0]["type"], "tool_use");
        // 线上名不得含 `:`。
        assert_eq!(out[1]["content"][0]["name"], "builtin__read_file");
        assert_eq!(out[1]["content"][0]["input"]["path"], "a");
        assert_eq!(out[2]["role"], "user");
        assert_eq!(out[2]["content"].as_array().unwrap().len(), 2);
        assert_eq!(out[2]["content"][1]["tool_use_id"], "t2");
        assert_eq!(out[3]["content"][0]["text"], "done");
    }

    fn run_fixture(sse: &str, names: WireNames) -> Vec<ModelChunk> {
        let mut parser = SseParser::new(names);
        let mut out = Vec::new();
        for line in sse.lines() {
            let step = parser.feed_line(line);
            out.extend(step.chunks.into_iter().map(|c| c.expect("chunk ok")));
            if step.finished {
                return out;
            }
        }
        out.push(parser.done());
        out
    }

    /// extended thinking 开启时的真实事件序列：thinking 块（含 signature_delta）→ text 块
    /// → tool_use 块 → message_delta(usage) → message_stop。
    const THINKING_THEN_TEXT_THEN_TOOL: &str = r#"event: message_start
data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"First, "}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"read the file."}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"EqQBCgIYAhIM"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Reading now."}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"builtin__read_file","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"a.rs\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}

event: message_stop
data: {"type":"message_stop"}
"#;

    #[test]
    fn thinking_blocks_become_reasoning_deltas_and_preserve_signatures() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:read_file".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        }];
        let chunks = run_fixture(THINKING_THEN_TEXT_THEN_TOOL, WireNames::from_tools(&tools));
        let kinds: Vec<&str> = chunks
            .iter()
            .map(|c| match c {
                ModelChunk::ReasoningDelta(_) => "reasoning",
                ModelChunk::ReasoningSignature(_) => "signature",
                ModelChunk::RedactedThinking(_) => "redacted_thinking",
                ModelChunk::TextDelta(_) => "text",
                ModelChunk::ToolCallStreaming { .. } => "tool_streaming",
                ModelChunk::ToolCall(_) => "tool",
                ModelChunk::Truncated => "truncated",
                ModelChunk::Done { .. } => "done",
            })
            .collect();
        assert_eq!(
            kinds,
            vec![
                "reasoning",
                "reasoning",
                "signature",
                "text",
                "tool_streaming",
                "tool",
                "done"
            ]
        );
        assert!(matches!(&chunks[0], ModelChunk::ReasoningDelta(r) if r == "First, "));
        assert!(matches!(&chunks[2], ModelChunk::ReasoningSignature(s) if s == "EqQBCgIYAhIM"));
        // `tool_use` 块开始（参数还在落）就要有信号，不能等到块结束的完整调用。
        assert!(matches!(chunks[4], ModelChunk::ToolCallStreaming { .. }));
        match &chunks[5] {
            ModelChunk::ToolCall(tc) => {
                assert_eq!(tc.id, "toolu_1");
                assert_eq!(tc.name, "builtin:read_file");
                assert_eq!(tc.arguments_json, r#"{"path":"a.rs"}"#);
            }
            other => panic!("unexpected {other:?}"),
        }
        match chunks.last().unwrap() {
            ModelChunk::Done { usage } => {
                assert_eq!(usage.input_tokens, 150, "cache reads count as input");
                assert_eq!(usage.cache_read_tokens, 50);
                assert_eq!(usage.output_tokens, 42);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn history_cache_breakpoint_and_thinking_echo() {
        let msgs = vec![
            ChatMessage::system("sys"),
            ChatMessage::user("hi"),
            ChatMessage::assistant_with_tools(
                "checking",
                vec![ToolCallRecord {
                    id: "t1".into(),
                    name: "builtin:read_file".into(),
                    arguments_json: r#"{"path":"a.rs"}"#.into(),
                }],
            )
            .with_reasoning("need to read a.rs")
            .with_reasoning_signature("sig-123")
            .with_redacted_thinking(vec!["opaque-blob".into()]),
            ChatMessage::tool_result("t1", "fn main() {}"),
        ];
        let (_, mut out) = convert_messages(&msgs, &WireNames::default());
        assert_eq!(out[1]["content"][0]["type"], "thinking");
        assert_eq!(out[1]["content"][0]["signature"], "sig-123");
        assert_eq!(out[1]["content"][1]["type"], "redacted_thinking");
        assert_eq!(out[1]["content"][1]["data"], "opaque-blob");
        assert_eq!(out[1]["content"][2]["type"], "text");
        attach_history_cache_breakpoint(&mut out);
        assert_eq!(
            out.last().unwrap()["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn dynamic_context_extends_history_and_stays_in_the_cached_prefix() {
        let mut messages = vec![
            ChatMessage::system("stable system"),
            ChatMessage::user("old request"),
            ChatMessage::assistant("old reply"),
            ChatMessage::user("new request"),
            ChatMessage::user("[Context]\nupdated workspace facts"),
        ];
        let names = WireNames::default();
        let (system, first) = convert_messages(&messages, &names);
        assert_eq!(system, "stable system");
        assert_eq!(first[3]["content"][0]["text"], messages[4].content);
        let mut first_cached = first.clone();
        attach_history_cache_breakpoint(&mut first_cached);
        assert_eq!(
            first_cached[2]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(
            first_cached[3]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );

        messages.push(ChatMessage::assistant_with_tools(
            "checking",
            vec![ToolCallRecord {
                id: "t1".into(),
                name: "builtin:read_file".into(),
                arguments_json: r#"{"path":"a.rs"}"#.into(),
            }],
        ));
        messages.push(ChatMessage::tool_result("t1", "fn main() {}"));
        let (next_system, mut next) = convert_messages(&messages, &names);
        assert_eq!(next_system, system);
        assert_eq!(next[..first.len()], first[..]);
        attach_history_cache_breakpoint(&mut next);
        assert_eq!(next[4]["content"][1]["id"], "t1");
        assert_eq!(next[5]["content"][0]["tool_use_id"], "t1");
        assert_eq!(next[5]["content"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn wide_tool_batch_keeps_the_previous_request_breakpoint() {
        let mut wire = vec![json!({"role":"user", "content":[{"type":"text", "text":"task"}]})];
        wire.push(json!({"role":"assistant", "content": (0..12)
            .map(|i| json!({"type":"tool_use", "id":format!("t{i}")})).collect::<Vec<_>>() }));
        wire.push(json!({"role":"user", "content": (0..12)
            .map(|i| json!({"type":"tool_result", "tool_use_id":format!("t{i}")})).collect::<Vec<_>>() }));
        attach_history_cache_breakpoint(&mut wire);
        assert_eq!(wire[0]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(wire[2]["content"][11]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn effective_thinking_budget_clamps_below_max_tokens() {
        let mut cfg = ModelConfig::direct("anthropic", "claude-sonnet-4-5", "");
        cfg.supports_reasoning = true;
        cfg.reasoning_budget_tokens = 10_000;
        assert_eq!(effective_thinking_budget(&cfg, 8192), Some(7168));
        assert_eq!(effective_thinking_budget(&cfg, 1500), None);
    }

    #[test]
    fn thinking_is_enabled_only_for_reasoning_profiles_and_lifts_max_tokens() {
        let mut cfg = ModelConfig::direct("anthropic", "claude-sonnet-4-5", "");
        assert_eq!(thinking_budget(&cfg), None);
        assert_eq!(request_max_tokens(&cfg), DEFAULT_MAX_TOKENS);
        cfg.reasoning_budget_tokens = 4096;
        assert_eq!(
            thinking_budget(&cfg),
            None,
            "budget alone does not enable thinking"
        );
        cfg.supports_reasoning = true;
        assert_eq!(thinking_budget(&cfg), Some(4096));
        cfg.max_output_tokens = 2048;
        assert_eq!(request_max_tokens(&cfg), 4096 + DEFAULT_MAX_TOKENS);
        cfg.max_output_tokens = 16_000;
        assert_eq!(request_max_tokens(&cfg), 16_000);
    }

    #[test]
    fn stop_reason_max_tokens_marks_truncation() {
        let sse = "event: content_block_delta\n\
                   data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\
                   event: message_delta\n\
                   data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"},\"usage\":{\"output_tokens\":42}}\n\
                   event: message_stop\n\
                   data: {\"type\":\"message_stop\"}\n";
        let chunks = run_fixture(sse, WireNames::default());
        assert!(matches!(&chunks[0], ModelChunk::TextDelta(t) if t == "partial"));
        assert!(matches!(chunks[chunks.len() - 2], ModelChunk::Truncated));
        assert!(matches!(chunks.last().unwrap(), ModelChunk::Done { .. }));
    }

    #[test]
    fn error_event_terminates_and_missing_message_stop_still_yields_done() {
        let mut parser = SseParser::new(WireNames::default());
        let step =
            parser.feed_line(r#"data: {"type":"error","error":{"message":"overloaded_error"}}"#);
        assert!(step.finished);
        assert!(step.chunks[0]
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("overloaded_error"));

        let truncated = "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n";
        let chunks = run_fixture(truncated, WireNames::default());
        assert!(matches!(&chunks[0], ModelChunk::TextDelta(t) if t == "partial"));
        assert!(matches!(chunks[1], ModelChunk::Done { .. }));
    }
}
