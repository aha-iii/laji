//! OpenAI Chat Completions（及兼容实现）SSE 适配。
//!
//! 兼容性处理：
//! - 部分网关不发 `finish_reason: "tool_calls"`，因此在 `[DONE]` 时也 flush 累积的 tool calls；
//! - `usage` 可能随最后一个 chunk 或独立 chunk 到达，统一在流结束时以单个 `Done` 上报；
//! - 推理正文：`delta.reasoning_content`（DeepSeek / 多数兼容网关）或 `delta.reasoning`
//!   （部分 OpenRouter 模型）→ `ModelChunk::ReasoningDelta`；OpenAI 官方 Chat Completions
//!   不回传推理正文，此路径自然为空。
//! - `usage.prompt_tokens_details.cached_tokens`（OpenAI / DeepSeek `prompt_cache_hit_tokens`）
//!   → `TokenUsage.cache_read_tokens`；网关完全不回传 usage（部分 Ollama / vLLM 配置）时按
//!   字符数估算并置 `estimated = true`。
//! - `api_key = None`（`api_key_required = false`）时不带 Authorization 头。
//!
//! SSE 解析在 [`SseParser`] 中，与网络层分离，便于用 fixture 做单测。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use futures::StreamExt;
use laji_core::{
    contains_dsml_marker, strip_dsml_blocks, tool_parameters_for_wire, AgentError,
    ChatMessage, DsmlStreamFilter, ModelChunk, ModelConfig, ModelStream,
    ModelToolCall, Role, TokenUsage, ToolDefinition,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::ReceiverStream;

mod desktop_reasoning;
mod desktop_transport;
use crate::cache_trace::CachePrefixTrace;
use crate::content_parts::{openai_message_content, MaterializedImages};
use crate::content_tool_calls::parse_content_tool_calls;
use crate::names::{wire_names_for_config, WireNames};
use crate::openai_adapter::OpenAiAdapter;
use crate::retry::{http_error, ProviderError};
use crate::role_openai;
use crate::utf8_stream::IncrementalUtf8;

/// 将 [`ChatMessage`] 转为 OpenAI Chat Completions 消息对象。
/// `role=tool` 且无 `tool_call_id` 时降级为 `user`，避免网关 400。
///
/// `echo_empty_reasoning`：DeepSeek thinking 模式下**必须**给带 `tool_calls` 的 assistant
/// 轮次带上 `reasoning_content` 字段——模型有些轮次只回 tool_call、不回推理，字段缺失会被
/// 判 400 `The reasoning_content in the thinking mode must be passed back to the API.`，
/// 整轮 Run 直接失败。空串即可通过（实测 200），因此这些轮次写 `""` 而不是省略。
fn chat_message_to_openai_json(
    m: &ChatMessage,
    names: &WireNames,
    echo_empty_reasoning: bool,
) -> serde_json::Value {
    if m.role == Role::Tool && m.tool_call_id.is_none() {
        return json!({
            "role": "user",
            "content": openai_message_content(m, &MaterializedImages::default()),
        });
    }
    let mut obj = json!({
        "role": role_openai(&m.role),
        "content": openai_message_content(m, &MaterializedImages::default()),
    });
    if let Some(tcs) = &m.tool_calls {
        obj["tool_calls"] = json!(tcs
            .iter()
            .map(|tc| json!({
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": names.wire(&tc.name),
                    "arguments": tc.arguments_json,
                }
            }))
            .collect::<Vec<_>>());
    }
    if let Some(id) = &m.tool_call_id {
        obj["tool_call_id"] = json!(id);
    }
    // thinking 模型（DeepSeek `reasoning_content`）要求 assistant 历史带回推理正文；
    // 只在确实有内容时写字段，避免给非 thinking 网关塞空字段。唯一例外见入参说明。
    if m.role == Role::Assistant {
        match m.reasoning_content.as_deref() {
            Some(rc) if !rc.trim().is_empty() => obj["reasoning_content"] = json!(rc),
            _ if echo_empty_reasoning
                && m.tool_calls.as_ref().is_some_and(|tcs| !tcs.is_empty()) =>
            {
                obj["reasoning_content"] = json!("");
            }
            _ => {}
        }
    }
    obj
}

/// 各网关开启 thinking 的请求字段名不一致，认不出就不发（未知字段会被严格网关判 400）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningWire {
    /// 不认识该网关：不发任何字段，保持厂商默认。
    Unknown,
    /// `api.deepseek.com`：`{"thinking":{"type":"enabled"}}` + `reasoning_effort`。
    DeepSeek,
    /// DashScope 兼容模式（Qwen3 等）：`{"enable_thinking":true}`。
    DashScope,
    /// OpenRouter 聚合网关：`{"reasoning":{"effort":...}}`。
    OpenRouter,
    /// OpenAI 官方（o 系 / gpt-5 系）：只有 `reasoning_effort`。
    OpenAi,
}

/// 由 `base_url` 推断 thinking 开关方言；**唯一**允许按网关特征猜测该字段的位置。
pub fn reasoning_wire_for(base_url: &str) -> ReasoningWire {
    let Ok(url) = reqwest::Url::parse(base_url.trim()) else { return ReasoningWire::Unknown };
    match url.host_str() {
        Some("api.deepseek.com") => ReasoningWire::DeepSeek,
        Some("opencode.ai" | "api.openai.com") => ReasoningWire::OpenAi,
        Some(h) if h == "dashscope.aliyuncs.com" || h.ends_with(".maas.aliyuncs.com") => ReasoningWire::DashScope,
        Some("openrouter.ai") => ReasoningWire::OpenRouter,
        _ => ReasoningWire::Unknown,
    }
}

/// `reasoning_budget_tokens` 是 Anthropic extended thinking 的 token 预算；OpenAI 兼容侧
/// 只有 low / high / max 三档，按预算折算。`None` = 不指定，用厂商默认档。
fn effort_for_budget(budget: u32) -> Option<&'static str> {
    match budget {
        0 => None,
        1..=2_048 => Some("low"),
        2_049..=8_192 => Some("high"),
        _ => Some("max"),
    }
}

/// `supports_reasoning` 的 profile 在请求体里显式打开 thinking。
///
/// Anthropic 侧开关是 `thinking.budget_tokens`；OpenAI 兼容侧没有统一字段，只能按方言下发。
/// 闸门只认 `supports_reasoning`——预算为 0 表示「不改厂商默认档」而不是「不要推理」：
/// DeepSeek V4 默认就是 thinking enabled + effort high。
/// OpenAI 兼容 `tools` 数组。抽成函数只为了能在单测里断言出站形状：
/// Gemini 只要 `function.parameters` 顶层缺 `description` 就整轮 400，
/// 而这条路径（经网关转发）失败时只能看到一句 `upstream_error`。
fn openai_tool_specs(tools: &[ToolDefinition], names: &WireNames) -> Vec<serde_json::Value> {
    tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": names.wire(&t.name),
                    "description": t.description,
                    "parameters": tool_parameters_for_wire(t),
                }
            })
        })
        .collect()
}

fn apply_reasoning_wire(body: &mut serde_json::Value, config: &ModelConfig) {
    if config.adapter.disable_thinking || !config.supports_reasoning {
        if config.adapter.disable_thinking
            && matches!(reasoning_wire_for(&config.base_url), ReasoningWire::DashScope)
        {
            body["enable_thinking"] = json!(false);
        }
        return;
    }
    let effort = effort_for_budget(config.reasoning_budget_tokens);
    match reasoning_wire_for(&config.base_url) {
        ReasoningWire::DeepSeek => {
            body["thinking"] = json!({ "type": "enabled" });
            if let Some(e) = effort {
                body["reasoning_effort"] = json!(e);
            }
        }
        ReasoningWire::DashScope => {
            body["enable_thinking"] = json!(true);
        }
        ReasoningWire::OpenRouter => {
            // OpenRouter 没有布尔开关，只能给 effort；给不出就不发，让网关自己默认。
            if let Some(e) = effort {
                body["reasoning"] = json!({ "effort": e });
            }
        }
        ReasoningWire::OpenAi => {
            if let Some(e) = effort {
                body["reasoning_effort"] = json!(e);
            }
        }
        ReasoningWire::Unknown => {}
    }
}

pub async fn stream(
    http: &Client,
    api_key: Option<&str>,
    messages: &[ChatMessage],
    tools: &[ToolDefinition],
    config: &ModelConfig,
) -> Result<ModelStream, ProviderError> {
    let base = if config.base_url.is_empty() {
        "https://api.openai.com/v1".to_string()
    } else {
        config.base_url.trim_end_matches('/').to_string()
    };
    let url = format!("{base}/chat/completions");
    let names = wire_names_for_config(config, tools);
    let adapter = OpenAiAdapter::from_config(config);

    let openai_messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            chat_message_to_openai_json(
                m,
                &names,
                config.supports_reasoning && reasoning_wire_for(&base) == ReasoningWire::DeepSeek,
            )
        })
        .collect();

    let tool_specs = openai_tool_specs(tools, &names);

    let mut body = json!({
        "model": config.model_id,
        "messages": openai_messages,
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    if !tool_specs.is_empty() {
        body["tools"] = json!(tool_specs);
        body["tool_choice"] = if config.require_tool_call {
            json!("required")
        } else {
            json!("auto")
        };
    }
    let is_openai_reasoning =
        config.supports_reasoning && reasoning_wire_for(&base) == ReasoningWire::OpenAi;
    if let Some(max_tokens) = adapter.request_max_tokens(config.max_output_tokens) {
        if is_openai_reasoning {
            body["max_completion_tokens"] = json!(max_tokens);
        } else {
            body["max_tokens"] = json!(max_tokens);
        }
    }
    if !is_openai_reasoning {
        if let Some(t) = config.temperature {
            body["temperature"] = json!(t);
        }
    }
    if reqwest::Url::parse(&base).ok().is_some_and(|url| url.host_str() == Some("api.openai.com")) {
        if let Some(sys) = messages.first().filter(|m| m.role == Role::System) {
            use sha2::{Digest, Sha256};
            let mut h = Sha256::new();
            h.update(config.model_id.as_bytes());
            h.update(b":");
            h.update(sys.content.as_bytes());
            let digest = h.finalize();
            let hex: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
            body["prompt_cache_key"] = json!(format!("laji-{hex}"));
        }
    }
    apply_reasoning_wire(&mut body, config);
    let send = |payload: &serde_json::Value| {
        let mut req = http.post(&url).json(payload);
        if let Some(key) = api_key {
            req = req.bearer_auth(key);
        }
        for (name, value) in &config.extra_headers {
            req = req.header(name, value);
        }
        async move {
            let resp = req.send().await.map_err(|e| ProviderError::Transport(e.to_string()))?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            Ok(resp)
        }
    };
    let desktop = tools.is_empty() && (config.adapter.disable_thinking || config.adapter.desktop_request);
    let resp = if desktop {
        desktop_transport::request(config, &mut body, send).await?
    } else {
        send(&body).await?
    };
    let single = desktop && (body["stream"] == false || resp.headers()
        .get("content-type").and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json")));
    let cache_trace = CachePrefixTrace::configured(&body, config).map(Box::new);
    let input_chars = body["messages"].to_string().len() + body["tools"].to_string().len();

    let (tx, rx) = tokio::sync::mpsc::channel(64);
    let promote_content = adapter.defer_text_deltas(!tools.is_empty());
    tokio::spawn(async move {
        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut decoder = IncrementalUtf8::new();
        let mut parser = SseParser::new(names)
            .with_input_chars(input_chars)
            .with_content_tool_call_promotion(promote_content);
        parser.cache_trace = cache_trace;

        if single {
            let mut bytes = Vec::new();
            while let Some(item) = stream.next().await {
                match item {
                    Ok(part) if bytes.len() + part.len() <= 1024 * 1024 => bytes.extend_from_slice(&part),
                    _ => {
                        let _ = tx.send(Err(AgentError::Model("桌面模型响应中断或超过 1 MiB".into()))).await;
                        return;
                    }
                }
            }
            match desktop_transport::validated_event(&bytes) {
                Some(event) => {
                    for item in parser.feed_line(&event).chunks.into_iter().chain(parser.finish()) {
                        if tx.send(item).await.is_err() { break; }
                    }
                }
                None => {
                    let _ = tx.send(Err(AgentError::Model("桌面模型响应不完整，已丢弃整批指令".into()))).await;
                }
            }
            return;
        }
        while let Some(item) = stream.next().await {
            let chunk = match item {
                Ok(b) => b,
                // 连接在对端被掐断（网关 reset / 中间链路断）：先把 parser 里已经攒完的
                // 正文与工具调用交出去，再带着 `stream_cut:` 前缀上报——Loop 据此把这一轮
                // 当「半截」处理（续写或重发），而不是把整个 Run 判失败。
                Err(e) => {
                    for out in parser.finish() {
                        if tx.send(out).await.is_err() {
                            return;
                        }
                    }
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
        // 连接结束但没收到 [DONE]：仍把已有结果交出去。
        for out in parser.finish() {
            let _ = tx.send(out).await;
        }
    });

    Ok(Box::pin(ReceiverStream::new(rx)))
}

/// 一行 SSE 产出的 chunk；`finished` 表示流已终结（`[DONE]` 或 provider 错误），
/// 之后的行应被忽略。
#[derive(Debug, Default)]
pub(crate) struct SseStep {
    pub chunks: Vec<laji_core::AgentResult<ModelChunk>>,
    pub finished: bool,
}

/// `LAJI_SSE_RAW_LOG=1` 时把引擎实际收到的每行 SSE 打到 stderr，用于定位
/// 「上游正常但本地收不全」这类传输层丢片。默认关闭，避免刷屏。
fn sse_raw_logging() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("LAJI_SSE_RAW_LOG").as_deref() == Ok("1"))
}

/// 单行 SSE 日志的预览长度。默认 240 字，诊断分片协议时用 `LAJI_SSE_RAW_MAX` 放大。
fn sse_raw_max_chars() -> usize {
    static MAX: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *MAX.get_or_init(|| {
        std::env::var("LAJI_SSE_RAW_MAX")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|n: &usize| *n > 0)
            .unwrap_or(240)
    })
}

/// 按字符截断日志预览，避免 UTF-8 边界 panic 和超长参数撑爆日志。
fn sse_preview(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// Chat Completions SSE 的增量解析器：按行喂入，累积 tool call 分片与 usage。
pub(crate) struct SseParser {
    names: WireNames,
    /// index → (id, name, args)；BTreeMap 保证按 index 顺序 flush。
    tool_acc: BTreeMap<u32, (String, String, String)>,
    usage: TokenUsage,
    /// 是否收到过 usage；否则流末按字符估算。
    usage_seen: bool,
    input_reported: bool,
    cache_trace: Option<Box<CachePrefixTrace>>,
    /// 请求体字符数（估算输入 token 用）。
    input_chars: usize,
    /// 已输出的正文 / 推理 / 参数字符数（估算输出 token 用）。
    output_chars: usize,
    /// Ollama 等：正文可能是 tool call JSON，流结束前暂存正文以便提升为 ToolCall。
    text_acc: String,
    /// true = 不把 content 增量推给客户端，流末再决定是 ToolCall 还是整段 TextDelta。
    defer_text_deltas: bool,
    /// true = 厂商因达到 `max_tokens` 截断了本轮（`finish_reason="length"`）。
    truncated: bool,
    /// 推理正文的展示过滤：DSML 工具调用标记（含跨分片）不下发给客户端。
    reasoning_display: DsmlStreamFilter,
    /// 非 defer 路径下正文的展示过滤，保证标记不进 UI。
    content_display: DsmlStreamFilter,
    /// 已就首个工具分片发过 `ToolCallStreaming`（每个响应只发一次）。
    tool_streaming_notified: bool,
    /// 本响应已经交出过至少一个完整 `ToolCall`。
    ///
    /// 不能只在 `finish()` 里看本轮 flush 的产出：厂商给了 `finish_reason="tool_calls"`
    /// 时调用在**流中**就 flush 掉了，`finish()` 再 flush 是空的，会被断流检测误判成
    /// 「宣告了却没交出参数」。
    tool_calls_emitted: bool,
    /// 最后一个非空 `finish_reason`：区分「正常收尾」与「工具调用中途被掐断」。
    finish_reason: Option<String>,
}

/// 按事件前缀切分被压进同一行的多个 SSE 事件——**只在 JSON 字符串之外切**。
///
/// 参数正文里合法地含这个前缀（CSS / SVG 的 data URI、贴进代码的 base64 串）。按文本
/// 硬切会把参数碎片从中间劈断，整片丢弃后剩下的括号仍然平衡（`{"hunks":,"intent":"…"}`），
/// 工具层于是报 `invalid arguments: expected value at line 1 column 10`（2026-11 实测，
/// 凡带 data URI 的 hunk 必现）。
fn split_sse_parts(raw: &str) -> Vec<&str> {
    const MARK: &str = concat!("da", "ta:");
    let bytes = raw.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut in_string = false;
    let mut escape = false;
    for (i, &b) in bytes.iter().enumerate() {
        if in_string {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        if b == b'"' {
            in_string = true;
        } else if i > start && bytes[i..].starts_with(MARK.as_bytes()) {
            parts.push(&raw[start..i]);
            start = i + MARK.len();
        }
    }
    parts.push(&raw[start..]);
    parts
}


impl SseParser {
    pub(crate) fn new(names: WireNames) -> Self {
        Self {
            names,
            tool_acc: BTreeMap::new(),
            usage: TokenUsage::default(),
            usage_seen: false,
            input_reported: false,
            cache_trace: None,
            input_chars: 0,
            output_chars: 0,
            text_acc: String::new(),
            defer_text_deltas: false,
            truncated: false,
            reasoning_display: DsmlStreamFilter::new(),
            content_display: DsmlStreamFilter::new(),
            tool_streaming_notified: false,
            tool_calls_emitted: false,
            finish_reason: None,
        }
    }

    pub(crate) fn with_content_tool_call_promotion(mut self, enabled: bool) -> Self {
        self.defer_text_deltas = enabled;
        self
    }

    pub(crate) fn with_input_chars(mut self, chars: usize) -> Self {
        self.input_chars = chars;
        self
    }

    /// 喂入一行（可带 `data:` 前缀与换行）。非 `data:` 行（注释、event 名、空行）被忽略。
    pub(crate) fn feed_line(&mut self, line: &str) -> SseStep {
        let mut step = SseStep::default();
        let line = line.trim();
        let Some(data) = line.strip_prefix("data:") else {
            return step;
        };
        // 代理 / 网关可能把多个 SSE 事件压进同一行（`data: {...}data: {...}`），或把若干
        // JSON 值首尾相连。逐个事件解析，别让一次 JSON 失败吞掉整行：工具调用的参数碎片
        // 常只有 1~7 个字符，丢一片就拼不出合法 JSON，旧行为会静默退化成「一调工具就结束」。
        for part in split_sse_parts(data)
            .into_iter()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            if part == "[DONE]" {
                // 同一行里 [DONE] 前面可能已经解析出事件（含 flush 出来的 ToolCall），
                // 直接赋值会把它们丢掉。
                step.chunks.extend(self.finish());
                step.finished = true;
                return step;
            }
            if sse_raw_logging() {
                eprintln!("[sse-raw] {}", sse_preview(part, sse_raw_max_chars()));
            }
            let mut parsed_any = false;
            for item in serde_json::Deserializer::from_str(part).into_iter::<StreamChunk>() {
                match item {
                    Ok(parsed) => {
                        parsed_any = true;
                        self.process_chunk(parsed, &mut step);
                    }
                    Err(e) => {
                        tracing::warn!(
                            error = %e,
                            raw = %sse_preview(part, 200),
                            "SSE JSON parse failed; remaining events in this line dropped"
                        );
                        break;
                    }
                }
                if step.finished {
                    return step;
                }
            }
            if !parsed_any {
                tracing::warn!(
                    raw = %sse_preview(part, 200),
                    "SSE data line produced no usable event"
                );
            }
        }
        step
    }

    /// 处理一个已解析的 SSE JSON 值。由 `feed_line` 逐个喂入，便于粘包恢复。
    fn process_chunk(&mut self, parsed: StreamChunk, step: &mut SseStep) {
        if let Some(err) = parsed.error {
            step.chunks.push(Err(AgentError::Model(format!(
                "provider error mid-stream: {}",
                err.message.unwrap_or_default()
            ))));
            step.finished = true;
            return;
        }
        if let Some(u) = parsed.usage {
            self.usage_seen = true;
            if let Some(input_tokens) = u.prompt_tokens {
                self.usage.input_tokens = input_tokens;
                self.input_reported = true;
            }
            self.usage.output_tokens = u.completion_tokens.unwrap_or(self.usage.output_tokens);
            if let Some(n) = u.completion_tokens_details.and_then(|d| d.reasoning_tokens)
                .or_else(|| u.output_tokens_details.and_then(|d| d.reasoning_tokens))
                .or(u.reasoning_tokens) {
                self.usage.reasoning_tokens = Some(n);
            }
            // OpenAI：prompt_tokens_details.cached_tokens；DeepSeek：顶层 prompt_cache_hit_tokens。
            let cached = u
                .prompt_tokens_details
                .and_then(|d| d.cached_tokens)
                .or(u.prompt_cache_hit_tokens);
            if let Some(c) = cached {
                self.usage.cache_read_tokens = c;
                self.usage.cache_read_reported = true;
            }
        }
        let Some(choice) = parsed.choices.and_then(|c| c.into_iter().next()) else {
            return;
        };
        if let Some(fr) = choice.finish_reason.as_deref() {
            if !fr.is_empty() {
                self.finish_reason = Some(fr.to_string());
            }
        }
        if let Some(delta) = choice.delta {
            // 推理先于正文：模型总是先思考再作答，分片到达顺序也如此。
            if let Some(r) = delta.reasoning_content.or(delta.reasoning) {
                if !r.is_empty() {
                    self.output_chars += r.len();
                    // 推理正文里也会出现 DSML 工具调用标记（常跨分片），过滤后才下发。
                    let shown = self.reasoning_display.push(&r);
                    if !shown.is_empty() {
                        step.chunks.push(Ok(ModelChunk::ReasoningDelta(shown)));
                    }
                }
            }
            if let Some(t) = delta.content {
                if !t.is_empty() {
                    self.output_chars += t.len();
                    self.text_acc.push_str(&t);
                    // defer 路径整段留到流末再定；其余路径逐片过展示过滤，标记不下发给客户端。
                    if !self.defer_text_deltas {
                        let shown = self.content_display.push(&t);
                        if !shown.is_empty() {
                            step.chunks.push(Ok(ModelChunk::TextDelta(shown)));
                        }
                    }
                }
            }
            if let Some(tcs) = delta.tool_calls {
                if self.defer_text_deltas {
                    self.flush_deferred_prose(&mut step.chunks);
                }
                // 首个工具分片 = 模型不再思考、开始落参数。此时参数 JSON 还远未完整
                // （厂商只在 `finish_reason="tool_calls"` 或流末才交出完整调用），
                // 必须先把「思考中」收口，否则整段参数生成期间 UI 没有任何进展。
                if !tcs.is_empty() && !self.tool_streaming_notified {
                    self.tool_streaming_notified = true;
                    // 首个分片通常带 name/id（OpenAI 兼容网关一致）；缺了也先报开场，
                    // 行名交给后续 `ToolCallStarted` 落定。
                    let first = tcs.first();
                    let tool_name = first
                        .and_then(|tc| tc.function.as_ref())
                        .and_then(|f| f.name.clone())
                        .filter(|n| !n.is_empty());
                    let call_id = first.and_then(|tc| tc.id.clone()).filter(|id| !id.is_empty());
                    step.chunks.push(Ok(ModelChunk::ToolCallStreaming { tool_name, call_id }));
                }
                for tc in tcs {
                    let idx = tc.index.unwrap_or(0);
                    let entry = self.tool_acc.entry(idx).or_default();
                    // 分片里的 `id` / `name` 只有首片带值；DeepSeek 官方流在后续每一片
                    // 都显式发 `"id":null,"name":""`。无条件覆盖会把首片的名字擦成空，
                    // flush 时整条调用被判「has no name」丢弃，run 静默/报断流（实测
                    // 2026-11-19）。只在非空时覆盖。
                    if let Some(id) = tc.id.filter(|id| !id.is_empty()) {
                        entry.0 = id;
                    }
                    if let Some(f) = tc.function {
                        if let Some(name) = f.name.filter(|n| !n.is_empty()) {
                            entry.1 = name;
                        }
                        if let Some(args) = f.arguments {
                            self.output_chars += args.len();
                            entry.2.push_str(&args);
                        }
                    }
                }
            }
        }
        if choice.finish_reason.as_deref() == Some("tool_calls") {
            if self.defer_text_deltas {
                self.flush_deferred_prose(&mut step.chunks);
            }
            step.chunks.extend(self.flush_tools());
        }
        // 厂商因 max_tokens 触顶而停：记下，流末发 `Truncated` 让 Loop 续写而不是当成完整回答。
        if choice.finish_reason.as_deref() == Some("length") {
            self.truncated = true;
        }
    }

    /// 流结束：flush 剩余 tool call 并给出 `Done`；从未收到 usage 时按字符估算。
    pub(crate) fn finish(&mut self) -> Vec<laji_core::AgentResult<ModelChunk>> {
        let mut out = Vec::new();
        // 截断（max_tokens）：工具参数 JSON 必然不完整，丢弃半截 tool call；正文保留。
        if !self.truncated {
            out.extend(self.flush_tools());
            let mut has_tool_call = out.iter().any(|c| matches!(c, Ok(ModelChunk::ToolCall(_))));
            // 正文出现过 DSML 标记时同样要提升（用完整 text_acc 判断，跨分片也不会漏）：
            // 否则除了「标记被当正文展示」，本轮调用还会整个丢掉、run 提前结束。
            if !has_tool_call && (self.defer_text_deltas || contains_dsml_marker(&self.text_acc)) {
                out.extend(self.promote_content_tool_calls());
                has_tool_call = out.iter().any(|c| matches!(c, Ok(ModelChunk::ToolCall(_))));
            }
            // 已发 `ToolCallStreaming`（模型明确宣告要调工具），却一个完整调用都没交出来，
            // 且不是被 max_tokens 截断——那是流在工具调用中途被上游掐断了。
            //
            // 旧行为是静默当成正常收尾：界面表现为「读了一下目录就没了」，run 不说一句
            // 话就结束，坏历史还落库让下一次重试原样重放（实测 2026-11-19，网关在工具
            // 调用的第一个分片之后直接断流，7 轮全部如此）。这里必须显式失败。
            if !has_tool_call && !self.tool_calls_emitted && self.tool_streaming_notified {
                out.push(Err(AgentError::Model(mid_tool_call_cut(
                    self.finish_reason.as_deref(),
                ))));
            }
        }
        // 展示过滤器压住的尾巴（含被截断的标记）在此放行；这些字符已计入 `output_chars`。
        let reasoning_tail = self.reasoning_display.finish();
        if !reasoning_tail.trim().is_empty() {
            out.push(Ok(ModelChunk::ReasoningDelta(reasoning_tail)));
        }
        let content_tail = self.content_display.finish();
        if !content_tail.is_empty() {
            out.push(Ok(ModelChunk::TextDelta(content_tail)));
        }
        if !self.text_acc.is_empty() {
            let pending = std::mem::take(&mut self.text_acc);
            if self.truncated {
                // defer 路径的正文尚未下发过，原样交回让 Loop 续写而不是静默丢弃；
                // 非 defer 路径已逐片过滤下发，再推一次客户端就会出现两遍。
                if self.defer_text_deltas {
                    self.output_chars += pending.len();
                    out.push(Ok(ModelChunk::TextDelta(pending)));
                }
            } else if self.defer_text_deltas {
                // 纯 tool JSON 已在 flush_tools / promote 中处理；其余正文（调工具前的规划）保留给 UI。
                // DSML 等部分提升场景：只丢弃调用块，剩余规划语仍要推给 UI。
                match parse_content_tool_calls(&pending, &self.names) {
                    None => {
                        let prose = strip_dsml_blocks(&pending);
                        if !prose.trim().is_empty() {
                            self.output_chars += prose.len();
                            out.insert(0, Ok(ModelChunk::TextDelta(prose)));
                        }
                    }
                    Some((remaining, _)) => {
                        if !remaining.trim().is_empty() {
                            self.output_chars += remaining.len();
                            out.insert(0, Ok(ModelChunk::TextDelta(remaining)));
                        }
                    }
                }
            }
        }
        if !self.input_reported {
            self.usage.input_tokens = crate::estimate_tokens(self.input_chars);
            self.usage.estimated = true;
        }
        if !self.usage_seen {
            self.usage.output_tokens = crate::estimate_tokens(self.output_chars);
        }
        if let Some(trace) = self.cache_trace.take() {
            trace.log(&self.usage);
        }
        if self.truncated {
            out.push(Ok(ModelChunk::Truncated));
        }
        out.push(Ok(ModelChunk::Done {
            usage: self.usage.clone(),
        }));
        out
    }

    /// 在 native tool_calls 或 finish 前，把暂存的非 JSON 正文推给 UI（interim 规划语）。
    fn flush_deferred_prose(&mut self, out: &mut Vec<laji_core::AgentResult<ModelChunk>>) {
        if self.text_acc.trim().is_empty() {
            return;
        }
        if let Some((remaining, _)) = parse_content_tool_calls(&self.text_acc, &self.names) {
            // 正文里混着可提升的调用块：只保留剩余规划语。
            self.text_acc = remaining;
            if self.text_acc.trim().is_empty() {
                self.text_acc.clear();
                return;
            }
        }
        // 兜底：识别不出的畸形标记同样不能进 UI（历史回放侧也会剥离）。
        let prose = strip_dsml_blocks(&self.text_acc);
        self.text_acc.clear();
        if prose.trim().is_empty() {
            return;
        }
        self.output_chars += prose.len();
        out.push(Ok(ModelChunk::TextDelta(prose)));
    }

    fn promote_content_tool_calls(&mut self) -> Vec<laji_core::AgentResult<ModelChunk>> {
        if self.text_acc.trim().is_empty() {
            return Vec::new();
        }
        let Some((remaining, calls)) = parse_content_tool_calls(&self.text_acc, &self.names) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        // 规划语先出（保持时序），调用随后。非 defer 路径的正文已逐片下发，不能再推一次。
        if !remaining.trim().is_empty() && self.defer_text_deltas {
            self.output_chars += remaining.len();
            out.push(Ok(ModelChunk::TextDelta(remaining)));
        }
        for tc in calls {
            self.output_chars += tc.arguments_json.len();
            out.push(Ok(ModelChunk::ToolCall(tc)));
        }
        self.text_acc.clear();
        out
    }

    fn flush_tools(&mut self) -> Vec<laji_core::AgentResult<ModelChunk>> {
        let mut out = Vec::new();
        for (idx, (id, name, args)) in std::mem::take(&mut self.tool_acc) {
            if name.is_empty() {
                tracing::warn!(index = idx, "SSE tool call has no name; dropped");
                continue;
            }
            let name = self.names.internal(&name);
            // 网关不给 id 时按位置补一个，但**必须带进程内序号**：`idx` 每个响应都从 0
            // 开始，只写 `call_{idx}` 会让同一会话的每一轮都产生 `call_0`，历史回放时
            // `role=tool.tool_call_id` 会配对到上一轮的调用上。
            let id = if id.is_empty() {
                format!("call_{idx}_{}", next_fallback_call_seq())
            } else {
                id
            };
            let args = args.trim();
            // 参数是分片式流；一片都没收到、或只收到半截（缺右括号），说明中途丢片了。
            // 旧行为补 "{}" 派发：工具拿到空参必然失败，run 随即静默收尾，界面表现为
            // 「一调工具就结束」。改成丢弃并告警，由 Loop 的半截调用重试兜底。
            // 注意：tool_acc 攒的是「已解析」文本，参数内容含换行/引号时拼出来未必是
            // 合法 JSON 文本（write_file 正文几乎必然含裸换行），不能用 serde_json 校验
            // 当完整性判据，否则会误杀正常调用。只判空或明显半截。
            if args.is_empty() || !args.starts_with('{') || !args.ends_with('}') {
                tracing::warn!(
                    tool = %name,
                    index = idx,
                    args_len = args.len(),
                    raw = %sse_preview(args, 120),
                    "SSE tool call arguments incomplete; dropped (loop will retry)"
                );
                continue;
            }
            out.push(Ok(ModelChunk::ToolCall(ModelToolCall {
                id,
                name,
                arguments_json: args.to_string(),
            })));
            self.tool_calls_emitted = true;
        }
        out
    }
}

/// 无 id 网关的兜底调用 id 序号（进程内单调，避免跨响应撞名）。
static FALLBACK_CALL_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_fallback_call_seq() -> u64 {
    FALLBACK_CALL_SEQ.fetch_add(1, Ordering::Relaxed)
}

/// 工具调用中途断流的错误文案。
///
/// 写清楚三件事，因为这条错误是用户唯一能看到的解释：**宣告了要调工具**、**参数一个
/// 字节都没来**、**不是模型的语法问题**。最后一句给的是下一步动作（重试 / 换模型），
/// 而不是让用户去猜——也不要臆断「历史被拒、只能新开会话」，那会把真正的原因藏起来。
fn mid_tool_call_cut(finish_reason: Option<&str>) -> String {
    format!(
        "stream ended in the middle of a tool call: the model announced a tool call but never delivered \
         any arguments (finish_reason={}). The response was cut off upstream — this is not a malformed \
         tool call produced by the model. Retry the run; if it keeps happening at the same point, try \
         another model.",
        finish_reason.unwrap_or("<none>")
    )
}

#[derive(Debug, Deserialize)]
struct StreamChunk {
    choices: Option<Vec<Choice>>,
    usage: Option<Usage>,
    error: Option<StreamError>,
}

#[derive(Debug, Deserialize)]
struct StreamError {
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Choice {
    delta: Option<Delta>,
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Delta {
    content: Option<String>,
    /// DeepSeek 与多数 OpenAI 兼容网关的推理字段。
    reasoning_content: Option<String>,
    /// 部分网关（OpenRouter 的 `include_reasoning`）使用的别名。
    reasoning: Option<String>,
    tool_calls: Option<Vec<ToolCallDelta>>,
}

#[derive(Debug, Deserialize)]
struct ToolCallDelta {
    index: Option<u32>,
    id: Option<String>,
    function: Option<FunctionDelta>,
}

#[derive(Debug, Deserialize)]
struct FunctionDelta {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Usage {
    prompt_tokens: Option<u32>,
    completion_tokens: Option<u32>,
    completion_tokens_details: Option<OutputDetails>,
    output_tokens_details: Option<OutputDetails>,
    reasoning_tokens: Option<u32>,
    prompt_tokens_details: Option<PromptTokensDetails>,
    /// DeepSeek 的 prompt cache 命中字段。
    prompt_cache_hit_tokens: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct OutputDetails {
    reasoning_tokens: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct PromptTokensDetails {
    cached_tokens: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolKind;

    #[test]
    fn reasoning_usage_is_optional_and_not_added_to_output() {
        for count in [None, Some(0), Some(12)] {
            let usage = json!({"completion_tokens":30,"completion_tokens_details":{"reasoning_tokens":count}});
            let sse = format!("data: {}\n\ndata: [DONE]\n",json!({"choices":[],"usage":usage}));
            let chunks = run_fixture(&sse, WireNames::default());
            let Some(ModelChunk::Done {usage}) = chunks.last() else { panic!() };
            assert_eq!(usage.output_tokens, 30);
            assert_eq!(usage.reasoning_tokens, count);
        }
    }

    /// 逐行喂入 fixture，收集全部 chunk（含流末 finish）。
    fn run_fixture(sse: &str, names: WireNames) -> Vec<ModelChunk> {
        let mut parser = SseParser::new(names);
        let mut out = Vec::new();
        let mut finished = false;
        for line in sse.lines() {
            let step = parser.feed_line(line);
            out.extend(step.chunks.into_iter().map(|c| c.expect("chunk ok")));
            if step.finished {
                finished = true;
                break;
            }
        }
        if !finished {
            out.extend(parser.finish().into_iter().map(|c| c.expect("chunk ok")));
        }
        out
    }

    /// 保留 `Err` 分片的版本：断流检测会主动产出错误，`run_fixture` 的 `.expect("chunk ok")`
    /// 会把这种「预期内的失败」变成 panic。
    fn run_fixture_raw(sse: &str, names: WireNames) -> Vec<laji_core::AgentResult<ModelChunk>> {
        let mut parser = SseParser::new(names);
        let mut out = Vec::new();
        let mut finished = false;
        for line in sse.lines() {
            let step = parser.feed_line(line);
            out.extend(step.chunks);
            if step.finished {
                finished = true;
                break;
            }
        }
        if !finished {
            out.extend(parser.finish());
        }
        out
    }

    /// DeepSeek 风格：`reasoning_content` 分片先到，正文后到，`[DONE]` 收尾。
    const REASONING_THEN_TEXT: &str = r#"data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":"Let me "}}]}

data: {"choices":[{"delta":{"reasoning_content":"check the tests."}}]}

data: {"choices":[{"delta":{"content":"The bug is "}}]}

data: {"choices":[{"delta":{"content":"in parse()."},"finish_reason":"stop"}]}

data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30}}

data: [DONE]
"#;

    #[test]
    fn tool_message_without_call_id_is_downgraded_to_user() {
        let m = ChatMessage {
            role: Role::Tool,
            content: "[Snipped stale read-only tool exchange]".into(),
            parts: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        };
        let obj = chat_message_to_openai_json(&m, &WireNames::default(), false);
        assert_eq!(obj["role"], "user");
        assert!(obj.get("tool_call_id").is_none());
    }

    #[test]
    fn assistant_reasoning_content_is_sent_back_to_provider() {
        let m = ChatMessage::assistant("final").with_reasoning("let me check the tests");
        let obj = chat_message_to_openai_json(&m, &WireNames::default(), false);
        assert_eq!(obj["reasoning_content"], "let me check the tests");

        // 非 thinking 轮次不写空字段，避免给不认识该字段的网关塞噪音。
        let plain = ChatMessage::assistant("final");
        let obj = chat_message_to_openai_json(&plain, &WireNames::default(), false);
        assert!(obj.get("reasoning_content").is_none());

        let blank = ChatMessage::assistant("final").with_reasoning("   ");
        let obj = chat_message_to_openai_json(&blank, &WireNames::default(), true);
        assert!(obj.get("reasoning_content").is_none());

        // 推理正文只挂在 assistant 轮次上。
        let user = ChatMessage::user("hi");
        let obj = chat_message_to_openai_json(&user, &WireNames::default(), true);
        assert!(obj.get("reasoning_content").is_none());
    }

    #[test]
    fn deepseek_thinking_tool_turn_without_reasoning_still_echoes_the_field() {
        // 现场（2026-10-30 run 73a898b4）：某轮只回 tool_call、没有推理正文，下一条请求回放
        // 这条 assistant 时少了 `reasoning_content` 字段 → DeepSeek 400
        // "The `reasoning_content` in the thinking mode must be passed back to the API."
        // 整轮 Run 因此失败。thinking 模式下必须带上该字段，空串即可通过（实测 200）。
        let m = ChatMessage::assistant_with_tools(
            "",
            vec![laji_core::ToolCallRecord {
                id: "call_1".into(),
                name: "run_terminal".into(),
                arguments_json: "{}".into(),
            }],
        );
        let obj = chat_message_to_openai_json(&m, &WireNames::default(), true);
        assert_eq!(obj["reasoning_content"], "");

        // 非 DeepSeek thinking 端点不加这个字段（维持原来的「不塞噪音」）。
        let obj = chat_message_to_openai_json(&m, &WireNames::default(), false);
        assert!(obj.get("reasoning_content").is_none());
    }

    #[test]
    fn reasoning_content_becomes_reasoning_deltas_before_text() {
        let chunks = run_fixture(REASONING_THEN_TEXT, WireNames::default());
        let kinds: Vec<&str> = chunks
            .iter()
            .map(|c| match c {
                ModelChunk::ReasoningDelta(_) => "reasoning",
                ModelChunk::ReasoningSignature(_) => "signature",
                ModelChunk::RedactedThinking(_) => "redacted_thinking",
                ModelChunk::TextDelta(_) => "text",
                ModelChunk::ToolCall(_) => "tool",
                ModelChunk::ToolCallStreaming { .. } => "tool_streaming",
                ModelChunk::Truncated => "truncated",
                ModelChunk::Done { .. } => "done",
            })
            .collect();
        assert_eq!(
            kinds,
            vec!["reasoning", "reasoning", "text", "text", "done"]
        );
        let reasoning: String = chunks
            .iter()
            .filter_map(|c| match c {
                ModelChunk::ReasoningDelta(r) => Some(r.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(reasoning, "Let me check the tests.");
        match chunks.last().unwrap() {
            ModelChunk::Done { usage } => {
                assert_eq!(usage.input_tokens, 120);
                assert_eq!(usage.output_tokens, 30);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// 参数正文里合法地含事件前缀（CSS / SVG 的 data URI）时不能按文本切事件：碎片被劈开、
    /// 整片丢弃后剩下的括号仍然平衡（`{"hunks":,"intent":…}`），工具层报
    /// `invalid arguments: expected value at line 1 column 10`（2026-11 实测必现）。
    #[test]
    fn data_uri_inside_arguments_survives_event_splitting() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:apply_patch".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::Write,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:apply_patch");
        let first = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"{wire}","arguments":""}}]}}]}"#
            .replace("{wire}", &wire);
        let uri = concat!("url(", "da", "ta:", "image/svg+xml;base64,PHN2Zy8+)");
        let args = format!(
            r#"{{"hunks":[{{"old":"fill: url(#g)","new":"{uri}"}}],"intent":"改图标","path":"docs/a.html"}}"#
        );
        let frag = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"function":{{"arguments":{}}}}}]}}}}]}}"#,
            serde_json::json!(args)
        );
        let finish = r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#;
        // 多个事件压在同一行：参数正文里的那个前缀不能被当成事件边界。
        let sse = [
            concat!("da", "ta: "),
            first.as_str(),
            concat!("da", "ta: "),
            frag.as_str(),
            concat!("da", "ta: "),
            finish,
            concat!("da", "ta: "),
            "[DONE]\n",
        ]
        .concat();
        let chunks = run_fixture(&sse, names);
        let tc = chunks
            .iter()
            .find_map(|c| match c {
                ModelChunk::ToolCall(tc) => Some(tc),
                _ => None,
            })
            .unwrap_or_else(|| panic!("data URI in args must not split the event: {chunks:?}"));
        assert_eq!(tc.arguments_json, args, "{chunks:?}");
        assert!(
            serde_json::from_str::<serde_json::Value>(&tc.arguments_json).is_ok(),
            "args must stay valid JSON: {chunks:?}"
        );
    }

    /// 代理把多个 SSE 事件压进一行时，旧实现一次 `serde_json::from_str` 失败就整行吞掉，
    /// 参数碎片全丢。两种粘包形式（带 data: 前缀 / 纯 JSON 首尾相连）都要能拼回完整调用。
    #[test]
    fn coalesced_sse_lines_still_assemble_tool_call() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:grep".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:grep");
        let first = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"{wire}","arguments":""}}]}}]}"#
            .replace("{wire}", &wire);
        let frag = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"pattern\":\"broker\"}"}}]}}]}"#;
        let finish = r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#;

        // 形式一：同一行里粘了两个 `data:` 事件。
        let sse = format!("data: {first}data: {frag}\ndata: {finish}\ndata: [DONE]\n");
        // 形式二：同一行里首尾相连两个裸 JSON 值。
        let sse2 = format!("data: {first}{frag}\ndata: {finish}\ndata: [DONE]\n");
        for sse in [&sse, &sse2] {
            let chunks = run_fixture(sse, names.clone());
            let tc = chunks
                .iter()
                .find_map(|c| match c {
                    ModelChunk::ToolCall(tc) => Some(tc),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("coalesced line must produce a tool call: {chunks:?}"));
            assert_eq!(tc.name, "builtin:grep", "{chunks:?}");
            assert_eq!(tc.arguments_json, r#"{"pattern":"broker"}"#, "{chunks:?}");
        }
    }

    /// DeepSeek 官方流：首片之后的每一片都重发 `"id":null,"name":""`。
    ///
    /// 无条件覆盖会让名字被擦成空串，flush 时整条调用被判「has no name」丢弃，
    /// run 于是报「宣告了工具调用却没交参数」（2026-11-19 实测，每次必现）。
    #[test]
    fn repeated_empty_name_shard_keeps_the_first_shard_name() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:grep".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:grep");
        let first = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"{wire}","arguments":""}}]}}]}"#
            .replace("{wire}", &wire);
        let frag1 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":null,"type":null,"function":{"name":"","arguments":"{\"pattern\":"}}]}}]}"#;
        let frag2 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":null,"type":null,"function":{"name":"","arguments":"\"broker\"}"}}]}}]}"#;
        let finish = r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#;
        let sse =
            format!("data: {first}\ndata: {frag1}\ndata: {frag2}\ndata: {finish}\ndata: [DONE]\n");
        let chunks = run_fixture(&sse, names);
        let tc = chunks
            .iter()
            .find_map(|c| match c {
                ModelChunk::ToolCall(tc) => Some(tc),
                _ => None,
            })
            .unwrap_or_else(|| panic!("empty name shards must not erase the call: {chunks:?}"));
        assert_eq!(tc.id, "call_1", "{chunks:?}");
        assert_eq!(tc.name, "builtin:grep", "{chunks:?}");
        assert_eq!(tc.arguments_json, r#"{"pattern":"broker"}"#, "{chunks:?}");
    }

    /// 只收到首片（工具名、空 arguments）就结束。
    ///
    /// 旧行为补 "{}" 派发 → 工具必失败、run 静默收尾；上一版改成丢弃交 Loop 重试 →
    /// 界面表现为「读了一下就没了」，网关那条断流在 UI 上完全不可见。现在必须显式报错：
    /// 已宣告工具调用 + 零参数分片 + 非 max_tokens 截断 = 流被上游掐断。
    #[test]
    fn tool_call_cut_after_first_chunk_surfaces_a_model_error() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:grep".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:grep");
        let first = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"{wire}","arguments":""}}]}}]}"#
            .replace("{wire}", &wire);
        let sse = format!("data: {first}\ndata: [DONE]\n");
        let chunks = run_fixture_raw(&sse, names);
        assert!(
            chunks
                .iter()
                .any(|c| matches!(c, Ok(ModelChunk::ToolCallStreaming { .. }))),
            "streaming signal should still reach the UI: {chunks:?}"
        );
        assert!(
            !chunks
                .iter()
                .any(|c| matches!(c, Ok(ModelChunk::ToolCall(_)))),
            "empty args must not become a fake {{}} call: {chunks:?}"
        );
        let err = chunks
            .iter()
            .find_map(|c| c.as_ref().err())
            .expect("mid-tool-call cut must surface as an error, not a silent finish");
        let msg = err.to_string();
        assert!(msg.contains("middle of a tool call"), "{msg}");
        assert!(msg.contains("finish_reason"), "{msg}");
    }

    /// 完整参数的正常调用不能被断流检测误伤（回归：错误分支只在 has_tool_call=false 时进）。
    #[test]
    fn complete_tool_call_is_not_flagged_as_cut() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:grep".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:grep");
        let first = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"{wire}","arguments":"{\"pattern\":\"x\"}"}}]}}]}"#
            .replace("{wire}", &wire);
        let sse = format!("data: {first}\ndata: [DONE]\n");
        let chunks = run_fixture_raw(&sse, names);
        assert!(
            !chunks.iter().any(|c| c.is_err()),
            "valid tool call must not raise: {chunks:?}"
        );
    }

    #[test]
    fn finish_reason_length_marks_truncation_and_drops_partial_tool_call() {
        // 正文先到，然后同一条 message 给出 tool_call 分片 + finish_reason=length：
        // 工具参数 JSON 在截断处不完整，必须丢弃，只保留正文并标记截断。
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\
                   data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"builtin_grep\",\"arguments\":\"{\\\"pat\"}}]},\"finish_reason\":\"length\"}]}\n\
                   data: [DONE]\n";
        let chunks = run_fixture(sse, WireNames::default());
        assert!(matches!(&chunks[0], ModelChunk::TextDelta(t) if t == "partial"));
        assert!(matches!(chunks[1], ModelChunk::ToolCallStreaming { .. }));
        assert!(matches!(chunks[2], ModelChunk::Truncated));
        assert!(matches!(chunks[3], ModelChunk::Done { .. }));
        assert!(
            !chunks.iter().any(|c| matches!(c, ModelChunk::ToolCall(_))),
            "partial tool call must be dropped: {chunks:?}"
        );
    }

    #[test]
    fn reasoning_alias_field_and_empty_strings_are_handled() {
        let sse = "data: {\"choices\":[{\"delta\":{\"reasoning\":\"hmm\"}}]}\n\
                   data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"\",\"content\":\"\"}}]}\n\
                   data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\
                   data: [DONE]\n";
        let chunks = run_fixture(sse, WireNames::default());
        assert!(matches!(&chunks[0], ModelChunk::ReasoningDelta(r) if r == "hmm"));
        assert!(matches!(&chunks[1], ModelChunk::TextDelta(t) if t == "ok"));
        assert_eq!(chunks.len(), 3, "empty fragments are dropped: {chunks:?}");
    }

    #[test]
    fn tool_call_fragments_are_assembled_and_flushed_without_done() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:read_file".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:read_file");
        let sse = format!(
            "data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":\"call_1\",\"function\":{{\"name\":\"{wire}\",\"arguments\":\"{{\\\"pa\"}}}}]}}}}]}}\n\
             data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"function\":{{\"arguments\":\"th\\\":\\\"a\\\"}}\"}}}}]}}}}]}}\n"
        );
        // 网关既没发 finish_reason 也没发 [DONE]：连接结束时仍要交出 tool call。
        // 首个分片先把「开始落参数」告诉 Loop（否则整段参数生成期间 UI 无事件）。
        let chunks = run_fixture(&sse, names);
        assert_eq!(chunks.len(), 3, "{chunks:?}");
        assert!(matches!(chunks[0], ModelChunk::ToolCallStreaming { .. }));
        match &chunks[1] {
            ModelChunk::ToolCall(tc) => {
                assert_eq!(tc.id, "call_1");
                assert_eq!(tc.name, "builtin:read_file");
                assert_eq!(tc.arguments_json, r#"{"path":"a"}"#);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(chunks[2], ModelChunk::Done { .. }));
    }

    #[test]
    fn write_file_arguments_announce_streaming_before_the_call_is_complete() {
        // 现场：Think 之后紧接 write_file，参数是整份文件正文，逐 token 生成几十秒。
        // 旧行为：厂商只在 `finish_reason=tool_calls` 才交出完整调用 → 这几十秒里
        // Loop/UI 一个事件都拿不到，时间线停在「思考中」。
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:write_file".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::Write,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:write_file");
        let mut sse = String::new();
        sse.push_str(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"let me write it.\"}}]}\n",
        );
        sse.push_str(&format!(
            "data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":\"call_1\",\"function\":{{\"name\":\"{wire}\",\"arguments\":\"{{\\\"path\\\":\\\"a.ts\\\",\\\"content\\\":\\\"\"}}}}]}}}}]}}\n"
        ));
        // 后面还有几十个正文分片：期间不得有任何可执行调用。
        for _ in 0..50 {
            sse.push_str(
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"line\\n\"}}]}}]}\n",
            );
        }
        sse.push_str(
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"}}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\
             data: [DONE]\n",
        );

        let chunks = run_fixture(&sse, names);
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
        // 关键时序：推理 → 参数开始生成 → （50 个分片静默）→ 完整调用 → done。
        assert_eq!(
            kinds,
            vec!["reasoning", "tool_streaming", "tool", "done"],
            "{chunks:?}"
        );
        assert!(matches!(&chunks[2], ModelChunk::ToolCall(tc) if tc.name == "builtin:write_file"));
    }

    #[test]
    fn cached_prompt_tokens_are_reported_and_missing_usage_is_estimated() {
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\
                   data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":2,\"prompt_tokens_details\":{\"cached_tokens\":60}}}\n\
                   data: [DONE]\n";
        match run_fixture(sse, WireNames::default()).last().unwrap() {
            ModelChunk::Done { usage } => {
                assert_eq!((usage.input_tokens, usage.cache_read_tokens), (100, 60));
                assert!(usage.cache_read_reported);
                assert!(!usage.estimated);
            }
            other => panic!("unexpected {other:?}"),
        }
        // DeepSeek 顶层字段。
        let sse = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":1,\"prompt_cache_hit_tokens\":4}}\ndata: [DONE]\n";
        match run_fixture(sse, WireNames::default()).last().unwrap() {
            ModelChunk::Done { usage } => assert_eq!(usage.cache_read_tokens, 4),
            other => panic!("unexpected {other:?}"),
        }
        // 无 usage：按字符估算（输入 400 字符 → 100 token；输出 8 字符 → 2 token）。
        let mut parser = SseParser::new(WireNames::default()).with_input_chars(400);
        parser.feed_line("data: {\"choices\":[{\"delta\":{\"content\":\"12345678\"}}]}");
        let done = parser.finish().pop().unwrap().unwrap();
        match done {
            ModelChunk::Done { usage } => {
                assert!(usage.estimated);
                assert!(!usage.cache_read_reported);
                assert_eq!((usage.input_tokens, usage.output_tokens), (100, 2));
            }
            other => panic!("unexpected {other:?}"),
        }

        let mut parser = SseParser::new(WireNames::default()).with_input_chars(400);
        parser.feed_line("data: {\"choices\":[],\"usage\":{\"completion_tokens\":1,\"prompt_tokens_details\":{\"cached_tokens\":0}}}");
        let ModelChunk::Done { usage } = parser.finish().pop().unwrap().unwrap() else {
            panic!("expected usage");
        };
        assert!(usage.cache_read_reported);
        assert!(usage.estimated);
        assert_eq!((usage.input_tokens, usage.cache_read_tokens), (100, 0));
    }

    #[test]
    fn deferred_prose_before_native_tool_calls_is_preserved() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:glob_file_search".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:glob_file_search");
        let sse = format!(
            "data: {{\"choices\":[{{\"delta\":{{\"content\":\"我先搜索项目结构。\"}}}}]}}\n\
             data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":\"c1\",\"function\":{{\"name\":\"{wire}\",\"arguments\":\"{{\\\"pattern\\\":\\\"*.ts\\\"}}\"}}}}]}}}},{{\"finish_reason\":\"tool_calls\"}}]}}\n\
             data: [DONE]\n"
        );
        let mut parser = SseParser::new(names).with_content_tool_call_promotion(true);
        let mut out = Vec::new();
        for line in sse.lines() {
            let step = parser.feed_line(line);
            out.extend(step.chunks.into_iter().map(|c| c.expect("chunk ok")));
            if step.finished {
                break;
            }
        }
        let kinds: Vec<&str> = out
            .iter()
            .map(|c| match c {
                ModelChunk::TextDelta(_) => "text",
                ModelChunk::ToolCallStreaming { .. } => "tool_streaming",
                ModelChunk::ToolCall(_) => "tool",
                ModelChunk::Done { .. } => "done",
                other => panic!("unexpected {other:?}"),
            })
            .collect();
        assert_eq!(
            kinds,
            vec!["text", "tool_streaming", "tool", "done"],
            "{out:?}"
        );
        assert!(
            out.iter()
                .any(|c| matches!(c, ModelChunk::TextDelta(t) if t.contains("搜索"))),
            "{out:?}"
        );
    }

    #[test]
    fn ollama_content_json_is_promoted_to_tool_call() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:grep".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"name\\\": \\\"builtin_grep\\\", \\\"arguments\\\": {\\\"query\\\": \\\"foo\\\", \\\"k\\\": 3}}\"}}]}\n\
                   data: [DONE]\n";
        let mut parser = SseParser::new(names).with_content_tool_call_promotion(true);
        let mut out = Vec::new();
        for line in sse.lines() {
            let step = parser.feed_line(line);
            out.extend(step.chunks.into_iter().map(|c| c.expect("chunk ok")));
            if step.finished {
                break;
            }
        }
        if !out.iter().any(|c| matches!(c, ModelChunk::ToolCall(_))) {
            out.extend(parser.finish().into_iter().map(|c| c.expect("chunk ok")));
        }
        assert!(
            out.iter()
                .any(|c| matches!(c, ModelChunk::ToolCall(tc) if tc.name == "builtin:grep")),
            "{out:?}"
        );
        assert!(
            !out.iter()
                .any(|c| matches!(c, ModelChunk::TextDelta(t) if t.contains("builtin_grep"))),
            "JSON tool call should not be shown as assistant text"
        );
    }

    #[test]
    fn provider_error_mid_stream_terminates() {
        let mut parser = SseParser::new(WireNames::default());
        let step = parser.feed_line("data: {\"error\":{\"message\":\"overloaded\"}}");
        assert!(step.finished);
        assert_eq!(step.chunks.len(), 1);
        assert!(step.chunks[0]
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("overloaded"));
    }

    fn reasoning_config(base_url: &str, budget: u32) -> ModelConfig {
        let mut cfg = ModelConfig::direct("openai_compatible", "m", base_url);
        cfg.supports_reasoning = true;
        cfg.reasoning_budget_tokens = budget;
        cfg
    }

    #[test]
    fn reasoning_wire_follows_known_gateway_hosts() {
        assert_eq!(
            reasoning_wire_for("https://api.deepseek.com/v1"),
            ReasoningWire::DeepSeek
        );
        assert_eq!(
            reasoning_wire_for("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            ReasoningWire::DashScope
        );
        assert_eq!(
            reasoning_wire_for("https://openrouter.ai/api/v1"),
            ReasoningWire::OpenRouter
        );
        assert_eq!(
            reasoning_wire_for("https://api.openai.com/v1"),
            ReasoningWire::OpenAi
        );
        // 自建网关不发未知字段：严格实现会把它当 400。
        assert_eq!(
            reasoning_wire_for("http://127.0.0.1:11434/v1"),
            ReasoningWire::Unknown
        );
    }

    #[test]
    fn effort_buckets_map_budget_and_zero_means_vendor_default() {
        assert_eq!(effort_for_budget(0), None);
        assert_eq!(effort_for_budget(1_024), Some("low"));
        assert_eq!(effort_for_budget(4_096), Some("high"));
        assert_eq!(effort_for_budget(16_384), Some("max"));
    }

    #[test]
    fn tool_specs_carry_root_schema_description_for_gemini() {
        // 现场：gemini-4-argon（opencode-go）报 `upstream_error`，上游文案是
        // `schema at top-level requires unspecified property 'description'`。
        // 这里锁住出站形状：`function.parameters` 顶层必须有非空 description。
        let tools = vec![ToolDefinition {
            name: "builtin:read_file".into(),
            description: "Read a UTF-8 text file inside the workspace.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let specs = openai_tool_specs(&tools, &names);
        let params = &specs[0]["function"]["parameters"];
        assert_eq!(
            params["description"],
            "Read a UTF-8 text file inside the workspace."
        );
        assert_eq!(params["type"], "object");
        assert_eq!(params["properties"]["path"]["type"], "string");
    }

    #[test]
    fn normal_chat_keeps_its_reasoning_budget() {
        let mut cfg = reasoning_config("https://opencode.ai/zen/go/v1", 4096);
        cfg.adapter.desktop_reasoning = Some(vec![]);
        let mut body = json!({});
        apply_reasoning_wire(&mut body, &cfg);
        assert_eq!(body, json!({"reasoning_effort":"high"}));
    }

    #[test]
    fn reasoning_profiles_leave_body_untouched_when_disabled() {
        let mut body = json!({ "model": "deepseek-flash" });
        let cfg = ModelConfig::direct(
            "openai_compatible",
            "deepseek-flash",
            "https://api.deepseek.com/v1",
        );
        apply_reasoning_wire(&mut body, &cfg);
        assert!(body.get("thinking").is_none());
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn deepseek_profile_sends_thinking_toggle_and_effort() {
        let mut body = json!({ "model": "deepseek-flash" });
        apply_reasoning_wire(
            &mut body,
            &reasoning_config("https://api.deepseek.com/v1", 4_096),
        );
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
        assert_eq!(body["reasoning_effort"], json!("high"));
    }

    #[test]
    fn deepseek_without_budget_still_enables_thinking() {
        // V4 默认 thinking enabled + high；预算为 0 表示不改档位，不是关闭开关。
        let mut body = json!({ "model": "deepseek-flash" });
        apply_reasoning_wire(
            &mut body,
            &reasoning_config("https://api.deepseek.com/v1", 0),
        );
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn unknown_gateway_gets_no_reasoning_fields() {
        let mut body = json!({ "model": "m" });
        apply_reasoning_wire(
            &mut body,
            &reasoning_config("http://127.0.0.1:11434/v1", 4_096),
        );
        assert!(body.get("thinking").is_none());
        assert!(body.get("reasoning_effort").is_none());
        assert!(body.get("reasoning").is_none());
        assert!(body.get("enable_thinking").is_none());
    }

    /// 正文里的 DSML 标记（含跨分片）不得下发给客户端；同一轮的调用要提升成真 ToolCall。
    /// 事故现场：非 defer 路径把 `<｜｜DSML｜｜ invoke …>` 原样当正文显示，且本轮调用整个丢掉。
    #[test]
    fn dsml_markup_in_content_is_filtered_and_promoted() {
        let tools = vec![laji_core::ToolDefinition {
            name: "builtin:read_file".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:read_file");
        let token = laji_core::DSML_TOKEN;
        let block = format!(
            "<{token} calls>\n<{token} invoke name=\"{wire}\">\n\
             <{token} parameter name=\"path\" string=\"true\">crates/a.rs</{token} parameter>\n\
             </{token} invoke>\n</{token} calls>"
        );
        // 把标记劈在两个分片之间：前半片停在 token 内部。
        let cut = block.find("DSML").unwrap() + 2;
        let frame = |text: &str| {
            format!(
                "data: {}\n",
                json!({"choices": [{"delta": {"content": text}}]})
            )
        };
        let sse = format!(
            "{}{}{}data: [DONE]\n",
            frame("先读文件。"),
            frame(&block[..cut]),
            frame(&block[cut..])
        );
        let chunks = run_fixture(&sse, names);
        let shown: String = chunks
            .iter()
            .filter_map(|c| match c {
                ModelChunk::TextDelta(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            shown.trim(),
            "先读文件。",
            "标记不得进 UI，规划语只出现一次：{chunks:?}"
        );
        assert!(
            chunks.iter().any(|c| matches!(c, ModelChunk::ToolCall(tc)
                if tc.name == "builtin:read_file" && tc.arguments_json.contains("crates/a.rs"))),
            "本轮调用必须被提升，不能整个丢掉：{chunks:?}"
        );
    }

    /// 推理正文里的 DSML 标记同样属于模型内部格式，不得下发。
    #[test]
    fn dsml_markup_in_reasoning_is_filtered() {
        let token = laji_core::DSML_TOKEN;
        let block = format!(
            "<{token} calls>\n<{token} invoke name=\"builtin__read_file\">\n\
             </{token} invoke>\n</{token} calls>"
        );
        let cut = block.find("DSML").unwrap() + 2;
        let frame = |text: &str| {
            format!(
                "data: {}\n",
                json!({"choices": [{"delta": {"reasoning_content": text}}]})
            )
        };
        let sse = format!(
            "{}{}{}data: [DONE]\n",
            frame("先想一下。"),
            frame(&block[..cut]),
            frame(&block[cut..])
        );
        let chunks = run_fixture(&sse, WireNames::default());
        let shown: String = chunks
            .iter()
            .filter_map(|c| match c {
                ModelChunk::ReasoningDelta(r) => Some(r.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(shown.trim(), "先想一下。", "{chunks:?}");
    }

    /// 线上常见变体：单竖线 + 空格（`< | DSML | calls> < | DSML | invoke ...>`）且被拆在多个分片里。
    /// 以前因为只认双全角 `｜｜DSML｜｜` 且单分片判断 `saw_dsml`，正文原样泄漏且 run 直接结束。
    #[test]
    fn dsml_single_pipe_spaced_variant_is_filtered_and_promoted() {
        let tools = vec![ToolDefinition {
            name: "builtin:run_terminal".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }];
        let names = WireNames::from_tools(&tools);
        let wire = names.wire("builtin:run_terminal");
        let block = format!(
            "< | DSML | calls> < | DSML | invoke name=\"{wire}\"> \
             < | DSML | parameter name=\"command\" string=\"true\">echo ok > out.txt</ | DSML | parameter> \
             < | DSML | parameter name=\"description\" string=\"true\">写文件</ | DSML | parameter> \
             </ | DSML | invoke> </ | DSML | calls>"
        );
        let frame = |text: &str| {
            format!(
                "data: {}\n",
                json!({"choices": [{"delta": {"content": text}}]})
            )
        };
        // 按极小碎片拆分（确保 DSML 标记本身跨分片）。
        let mut sse = frame("把输出落到文件。\n");
        let mut i = 0;
        let chars: Vec<char> = block.chars().collect();
        while i < chars.len() {
            let end = (i + 5).min(chars.len());
            let piece: String = chars[i..end].iter().collect();
            sse.push_str(&frame(&piece));
            i = end;
        }
        sse.push_str("data: [DONE]\n");

        let chunks = run_fixture(&sse, names);
        let shown: String = chunks
            .iter()
            .filter_map(|c| match c {
                ModelChunk::TextDelta(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            shown.trim(),
            "把输出落到文件。",
            "单竖线 DSML 标记不得进 UI：{chunks:?}"
        );
        assert!(
            chunks.iter().any(|c| matches!(c, ModelChunk::ToolCall(tc)
                if tc.name == "builtin:run_terminal"
                    && tc.arguments_json.contains("echo ok > out.txt"))),
            "单竖线 DSML 调用必须提升为 ToolCall：{chunks:?}"
        );
    }
}
