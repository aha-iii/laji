//! 模型回放与录制：`ModelClient` 的两个装饰器 + 请求指纹。
//!
//! 文件格式 `replay/<slug>.jsonl`：每行一次 `chat_stream` 调用（[`ReplayRecord`]），按调用顺序排列。
//! 一个 Run 的所有模型调用（含子 agent、Plan 续接、对话压缩）串行发生，因此「第 N 次调用」
//! 是稠密单调的，可以直接按序号回放。
//!
//! # 请求指纹
//!
//! 指纹是消息列表的**结构摘要**（[`digest_messages`]），而不是全文哈希：system prompt 含机器相关的
//! 环境快照与临时工作区路径，工具输出含编译耗时等非确定内容，全文哈希会让录制无法跨机器复用。
//! 每条消息折成一个短串（角色 + 稳定内容摘要），回放时逐条比对，第一处不同即报
//! [`EvalError::ReplayMismatch`] 并给出位置，而不是静默把录制答复配给错误的请求。
//!
//! 手写的录制可以不带指纹（`digest = null`）：首次回放通过后用 `seal_replay` 写回，此后严格校验。

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::Stream;
use laji_core::{
    AgentError, AgentResult, ChatMessage, ModelChunk, ModelClient, ModelConfig, ModelStream,
    ModelToolCall, Role, TokenUsage, ToolDefinition,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{EvalError, EvalResult};

/// 消息摘要里内容哈希的十六进制长度；8 字节足以区分同一 Run 内的消息，且便于肉眼比对。
const CONTENT_HASH_HEX: usize = 16;
/// 工具结果摘要保留首行的最大字符数。
const TOOL_FIRST_LINE_CHARS: usize = 80;

/// 回放文件里的单个模型输出块；与 `ModelChunk` 一一对应，`done` 携带 usage。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RecordedChunk {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: serde_json::Value,
    },
    Done {
        input_tokens: u32,
        output_tokens: u32,
    },
    /// 模型因 max_tokens 被厂商截断（`finish_reason=length` / `stop_reason=max_tokens`）。
    Truncated,
    /// 流在 `chat_stream` 返回前失败（鉴权 / 网络 / 厂商错误）；回放时原样返回 `AgentError::Model`。
    Error {
        message: String,
    },
}

/// 一次 `chat_stream` 调用的录制。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayRecord {
    /// 1-based 调用序号；仅供阅读，回放按行序。
    pub call: u32,
    /// 请求消息的结构摘要；`None` = 未封印（手写、尚未校验）。
    #[serde(default)]
    pub digest: Option<Vec<String>>,
    /// `digest` 的 sha256 前缀，便于 diff 工具一眼看出是否变化。
    #[serde(default)]
    pub fingerprint: Option<String>,
    /// 录制时观测到的首块延迟（毫秒）；仅记录，回放不等待。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    /// 回放时在返回流之前显式等待的毫秒数；用于构造墙钟预算类 fixture。录制不会写入该字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleep_ms: Option<u64>,
    pub chunks: Vec<RecordedChunk>,
}

fn short_hash(s: &str) -> String {
    let h = Sha256::digest(s.as_bytes());
    let hex: String = h.iter().map(|b| format!("{b:02x}")).collect();
    hex[..CONTENT_HASH_HEX].to_string()
}

/// 单条消息的摘要。规则：
/// - `system` → `system`（内容不参与：含环境快照与临时路径）；
/// - `user` → `user:<hash(content)>`（动态上下文里的临时工作区路径归一化）；
/// - `assistant` → `assistant:<hash(content)>|<tool 名逗号连接>`；
/// - `tool` → `tool:<call_id>:<首行截断>`（首行在 builtin 工具里是稳定的状态行，如 `exit_code=0`）。
pub fn digest_message(m: &ChatMessage) -> String {
    match m.role {
        Role::System => "system".to_string(),
        Role::User => {
            let workspace = m
                .content
                .strip_prefix(laji_core::DYNAMIC_CONTEXT_PREFIX)
                .and_then(|body| {
                    let mut lines = body.lines();
                    lines.find(|line| *line == "# Environment")?;
                    // Prompt sections can be separated by Markdown blank lines.
                    // Do not search past the first field in the environment.
                    lines.find(|line| !line.trim().is_empty())
                })
                .and_then(|line| {
                    line.strip_prefix("- Workspace: `")
                        .or_else(|| line.strip_prefix("- Workspace root: `"))
                })
                .and_then(|root| root.strip_suffix('`'))
                .filter(|root| !root.is_empty());
            let hash = match workspace {
                Some(root) => short_hash(&m.content.replace(root, "<workspace>")),
                None => short_hash(&m.content),
            };
            format!("user:{hash}")
        }
        Role::Assistant => {
            let tools = m
                .tool_calls
                .as_ref()
                .map(|calls| {
                    calls
                        .iter()
                        .map(|c| c.name.as_str())
                        .collect::<Vec<_>>()
                        .join(",")
                })
                .unwrap_or_default();
            format!("assistant:{}|{tools}", short_hash(&m.content))
        }
        Role::Tool => {
            let first: String = normalize_volatile(m.content.lines().next().unwrap_or_default())
                .trim()
                .chars()
                .take(TOOL_FIRST_LINE_CHARS)
                .collect();
            format!(
                "tool:{}:{first}",
                m.tool_call_id.as_deref().unwrap_or_default()
            )
        }
    }
}

/// 把每次运行都不同的片段替换为占位符：目前只有 UUID（子 agent 结果头部带子 Run id）。
fn normalize_volatile(line: &str) -> String {
    static UUID: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let uuid = UUID.get_or_init(|| {
        regex::Regex::new(
            r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
        )
        .expect("static regex")
    });
    uuid.replace_all(line, "<uuid>").into_owned()
}

pub fn digest_messages(messages: &[ChatMessage]) -> Vec<String> {
    messages.iter().map(digest_message).collect()
}

pub fn fingerprint_of(digest: &[String]) -> String {
    short_hash(&digest.join("\n"))
}

/// 读取 JSONL；空行跳过，任一行解析失败即报错并给出行号。
pub fn load_replay(path: &Path) -> EvalResult<Vec<ReplayRecord>> {
    let text = std::fs::read_to_string(path).map_err(|e| EvalError::Io {
        path: path.to_path_buf(),
        source: e,
    })?;
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let rec: ReplayRecord = serde_json::from_str(line).map_err(|e| EvalError::Replay {
            path: path.to_path_buf(),
            line: i + 1,
            reason: e.to_string(),
        })?;
        if rec.chunks.is_empty() {
            return Err(EvalError::Replay {
                path: path.to_path_buf(),
                line: i + 1,
                reason: "chunks must not be empty".into(),
            });
        }
        out.push(rec);
    }
    if out.is_empty() {
        return Err(EvalError::Replay {
            path: path.to_path_buf(),
            line: 0,
            reason: "no records".into(),
        });
    }
    Ok(out)
}

/// 每行一个紧凑 JSON；先写临时文件再 rename，中途失败不会留下半个文件。
pub fn save_replay(path: &Path, records: &[ReplayRecord]) -> EvalResult<()> {
    let io = |e: std::io::Error| EvalError::Io {
        path: path.to_path_buf(),
        source: e,
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io)?;
    }
    let mut body = String::new();
    for r in records {
        body.push_str(&serde_json::to_string(r).map_err(|e| EvalError::Other(e.to_string()))?);
        body.push('\n');
    }
    let tmp = path.with_extension("jsonl.tmp");
    std::fs::write(&tmp, body).map_err(io)?;
    std::fs::rename(&tmp, path).map_err(io)?;
    Ok(())
}

/// 观测到的一次调用：回放 / 录制客户端都记录，供 `seal` 与报告使用。
#[derive(Debug, Clone)]
pub struct ObservedCall {
    pub call: u32,
    pub digest: Vec<String>,
}

/// 按序回放录制好的模型输出。`Send + Sync`，可被 Loop 的并发路径共享。
pub struct ReplayModelClient {
    records: Vec<ReplayRecord>,
    next: AtomicU32,
    observed: Mutex<Vec<ObservedCall>>,
    /// 首个不匹配的结构化描述；`chat_stream` 只能返回 `AgentError`，runner 从这里取详情。
    mismatch: Mutex<Option<EvalError>>,
    strict: bool,
}

impl ReplayModelClient {
    /// `strict = false` 时忽略已有指纹（用于重新封印一份内容已改的录制）。
    pub fn new(records: Vec<ReplayRecord>, strict: bool) -> Self {
        Self {
            records,
            next: AtomicU32::new(0),
            observed: Mutex::new(Vec::new()),
            mismatch: Mutex::new(None),
            strict,
        }
    }

    pub fn from_file(path: &Path, strict: bool) -> EvalResult<Self> {
        Ok(Self::new(load_replay(path)?, strict))
    }

    pub fn calls_made(&self) -> u32 {
        self.next.load(Ordering::SeqCst)
    }

    pub fn recorded(&self) -> usize {
        self.records.len()
    }

    pub fn take_mismatch(&self) -> Option<EvalError> {
        self.mismatch.lock().ok().and_then(|mut m| m.take())
    }

    pub fn observed(&self) -> Vec<ObservedCall> {
        self.observed.lock().map(|o| o.clone()).unwrap_or_default()
    }

    /// 把本次观测到的摘要写回记录（保留 chunks），返回新的记录列表。
    pub fn sealed_records(&self) -> Vec<ReplayRecord> {
        let observed = self.observed();
        self.records
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let mut r = r.clone();
                if let Some(o) = observed.get(i) {
                    r.fingerprint = Some(fingerprint_of(&o.digest));
                    r.digest = Some(o.digest.clone());
                    r.call = o.call;
                }
                r
            })
            .collect()
    }

    fn check_digest(&self, call: u32, rec: &ReplayRecord, actual: &[String]) -> AgentResult<()> {
        let Some(expected) = rec.digest.as_ref().filter(|_| self.strict) else {
            return Ok(());
        };
        let max = expected.len().max(actual.len());
        for i in 0..max {
            let e = expected.get(i).map(String::as_str).unwrap_or("<none>");
            let a = actual.get(i).map(String::as_str).unwrap_or("<none>");
            if e != a {
                let err = EvalError::ReplayMismatch {
                    call,
                    position: i,
                    expected: e.to_string(),
                    actual: a.to_string(),
                };
                let msg = err.to_string();
                if let Ok(mut m) = self.mismatch.lock() {
                    if m.is_none() {
                        *m = Some(err);
                    }
                }
                return Err(AgentError::Model(msg));
            }
        }
        Ok(())
    }
}

fn chunk_to_model(c: &RecordedChunk) -> AgentResult<ModelChunk> {
    Ok(match c {
        RecordedChunk::Text { text } => ModelChunk::TextDelta(text.clone()),
        RecordedChunk::Reasoning { text } => ModelChunk::ReasoningDelta(text.clone()),
        RecordedChunk::ToolCall {
            id,
            name,
            arguments,
        } => ModelChunk::ToolCall(ModelToolCall {
            id: id.clone(),
            name: name.clone(),
            arguments_json: arguments.to_string(),
        }),
        RecordedChunk::Done {
            input_tokens,
            output_tokens,
        } => ModelChunk::Done {
            usage: TokenUsage {
                input_tokens: *input_tokens,
                output_tokens: *output_tokens,
                ..TokenUsage::default()
            },
        },
        RecordedChunk::Truncated => ModelChunk::Truncated,
        RecordedChunk::Error { message } => return Err(AgentError::Model(message.clone())),
    })
}

#[async_trait]
impl ModelClient for ReplayModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        _tools: &[ToolDefinition],
        _config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        let idx = self.next.fetch_add(1, Ordering::SeqCst);
        let call = idx + 1;
        let digest = digest_messages(messages);
        if let Ok(mut o) = self.observed.lock() {
            o.push(ObservedCall {
                call,
                digest: digest.clone(),
            });
        }
        let Some(rec) = self.records.get(idx as usize) else {
            let err = EvalError::ReplayExhausted {
                call,
                recorded: self.records.len(),
            };
            let msg = err.to_string();
            if let Ok(mut m) = self.mismatch.lock() {
                if m.is_none() {
                    *m = Some(err);
                }
            }
            return Err(AgentError::Model(msg));
        };
        self.check_digest(call, rec, &digest)?;
        if let Some(ms) = rec.sleep_ms {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
        // 首块就是 error：与真实客户端一样在拿到流之前失败。
        if let Some(RecordedChunk::Error { message }) = rec.chunks.first() {
            return Err(AgentError::Model(message.clone()));
        }
        let items: Vec<AgentResult<ModelChunk>> = rec.chunks.iter().map(chunk_to_model).collect();
        Ok(Box::pin(futures::stream::iter(items)))
    }
}

/// 包装真实客户端，把每次调用的请求摘要与完整输出追加到内存并落盘为 JSONL。
///
/// 只在 eval crate 内使用：model crate 不需要知道回放格式。
pub struct RecordingModelClient {
    inner: Arc<dyn ModelClient>,
    path: PathBuf,
    records: Arc<Mutex<Vec<ReplayRecord>>>,
    next: AtomicU32,
}

impl RecordingModelClient {
    pub fn new(inner: Arc<dyn ModelClient>, path: PathBuf) -> Self {
        Self {
            inner,
            path,
            records: Arc::new(Mutex::new(Vec::new())),
            next: AtomicU32::new(0),
        }
    }

    pub fn records(&self) -> Vec<ReplayRecord> {
        self.records.lock().map(|r| r.clone()).unwrap_or_default()
    }

    /// 全部调用结束后写文件；Run 中途每个流结束时也会覆盖写一次，进程被杀最多丢最后一轮。
    pub fn flush(&self) -> EvalResult<()> {
        let recs = self.records();
        if recs.is_empty() {
            return Ok(());
        }
        save_replay(&self.path, &recs)
    }
}

/// 透传 inner 流并收集 chunk；流结束（`Done`、错误或提前终止）时把记录写入共享列表并落盘。
struct RecordingStream {
    inner: ModelStream,
    chunks: Vec<RecordedChunk>,
    started: Instant,
    first_chunk_at: Option<Instant>,
    call: u32,
    digest: Vec<String>,
    sink: Arc<Mutex<Vec<ReplayRecord>>>,
    path: PathBuf,
    finished: bool,
}

impl RecordingStream {
    fn record_chunk(&mut self, c: &AgentResult<ModelChunk>) {
        if self.first_chunk_at.is_none() {
            self.first_chunk_at = Some(Instant::now());
        }
        let rc = match c {
            // 分片信号与 thinking 加密签名不进回放记录（保持既有录制格式与旧文件兼容）。
            Ok(ModelChunk::ToolCallStreaming { .. })
            | Ok(ModelChunk::ReasoningSignature(_))
            | Ok(ModelChunk::RedactedThinking(_)) => return,
            Ok(ModelChunk::TextDelta(t)) => RecordedChunk::Text { text: t.clone() },
            Ok(ModelChunk::ReasoningDelta(t)) => RecordedChunk::Reasoning { text: t.clone() },
            Ok(ModelChunk::ToolCall(tc)) => RecordedChunk::ToolCall {
                id: tc.id.clone(),
                name: tc.name.clone(),
                arguments: serde_json::from_str(&tc.arguments_json)
                    .unwrap_or(serde_json::Value::String(tc.arguments_json.clone())),
            },
            Ok(ModelChunk::Done { usage }) => RecordedChunk::Done {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
            },
            Ok(ModelChunk::Truncated) => RecordedChunk::Truncated,
            Err(e) => RecordedChunk::Error {
                message: e.to_string(),
            },
        };
        self.chunks.push(rc);
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        let latency = self
            .first_chunk_at
            .map(|t| t.duration_since(self.started).as_millis() as u64);
        let rec = ReplayRecord {
            call: self.call,
            digest: Some(self.digest.clone()),
            fingerprint: Some(fingerprint_of(&self.digest)),
            latency_ms: latency,
            sleep_ms: None,
            chunks: std::mem::take(&mut self.chunks),
        };
        let snapshot = match self.sink.lock() {
            Ok(mut recs) => {
                recs.push(rec);
                recs.clone()
            }
            Err(_) => return,
        };
        if let Err(e) = save_replay(&self.path, &snapshot) {
            tracing::warn!(error = %e, path = %self.path.display(), "cannot persist replay record");
        }
    }
}

impl Stream for RecordingStream {
    type Item = AgentResult<ModelChunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(item)) => {
                self.record_chunk(&item);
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

impl Drop for RecordingStream {
    /// Loop 在取消时直接 drop 流；已收到的 chunk 仍然落盘，便于排查。
    fn drop(&mut self) {
        if !self.chunks.is_empty() {
            self.finish();
        }
    }
}

#[async_trait]
impl ModelClient for RecordingModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        let call = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let digest = digest_messages(messages);
        let started = Instant::now();
        let inner = match self.inner.chat_stream(messages, tools, config).await {
            Ok(s) => s,
            Err(e) => {
                let rec = ReplayRecord {
                    call,
                    digest: Some(digest.clone()),
                    fingerprint: Some(fingerprint_of(&digest)),
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    sleep_ms: None,
                    chunks: vec![RecordedChunk::Error {
                        message: e.to_string(),
                    }],
                };
                if let Ok(mut recs) = self.records.lock() {
                    recs.push(rec);
                }
                // 录制失败不覆盖原始模型错误：调用方需要看到的是厂商返回了什么。
                if let Err(fe) = self.flush() {
                    tracing::warn!(error = %fe, "cannot persist replay record");
                }
                return Err(e);
            }
        };
        Ok(Box::pin(RecordingStream {
            inner,
            chunks: Vec::new(),
            started,
            first_chunk_at: None,
            call,
            digest,
            sink: self.records.clone(),
            path: self.path.clone(),
            finished: false,
        }))
    }
}

/// 计数装饰器：统计 `chat_stream` 调用次数（= 报告里的 `turns`，含子 agent 与压缩调用）。
pub struct MeteredModelClient {
    inner: Arc<dyn ModelClient>,
    calls: AtomicU32,
}

impl MeteredModelClient {
    pub fn new(inner: Arc<dyn ModelClient>) -> Self {
        Self {
            inner,
            calls: AtomicU32::new(0),
        }
    }

    pub fn calls(&self) -> u32 {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ModelClient for MeteredModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inner.chat_stream(messages, tools, config).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;
    use laji_core::ToolCallRecord;

    fn cfg() -> ModelConfig {
        ModelConfig::direct("replay", "replay", "")
    }

    fn rec(call: u32, digest: Option<Vec<String>>, chunks: Vec<RecordedChunk>) -> ReplayRecord {
        ReplayRecord {
            call,
            fingerprint: digest.as_ref().map(|d| fingerprint_of(d)),
            digest,
            latency_ms: None,
            sleep_ms: None,
            chunks,
        }
    }

    #[test]
    fn normalize_only_dynamic_workspace_paths_and_keep_content_changes() {
        let digest = |root: &str, gap: &str, rule: &str| {
            digest_message(&ChatMessage::user(format!(
                "{}# Environment\n{gap}- Workspace: `{root}`\n# Rules\n{rule}",
                laji_core::DYNAMIC_CONTEXT_PREFIX
            )))
        };
        for gap in ["", "\n", "  \n\n"] {
            assert_eq!(digest("/one", gap, "a"), digest("/two", gap, "a"));
            assert_ne!(digest("/one", gap, "a"), digest("/two", gap, "b"));
        }
        assert_ne!(
            digest_message(&ChatMessage::user("# Environment\n- Workspace: `/one`")),
            digest_message(&ChatMessage::user("# Environment\n- Workspace: `/two`"))
        );
    }

    #[test]
    fn digest_ignores_system_content_and_keeps_tool_first_line() {
        let a = vec![
            ChatMessage::system("machine A /tmp/x"),
            ChatMessage::user("fix it"),
            ChatMessage::assistant_with_tools(
                "",
                vec![ToolCallRecord {
                    id: "c1".into(),
                    name: "builtin:run_terminal".into(),
                    arguments_json: "{}".into(),
                }],
            ),
            ChatMessage::tool_result("c1", "exit_code=0\n--- stdout ---\nfinished in 0.31s"),
        ];
        let mut b = a.clone();
        b[0] = ChatMessage::system("machine B /tmp/y");
        b[3] = ChatMessage::tool_result("c1", "exit_code=0\n--- stdout ---\nfinished in 0.02s");
        assert_eq!(digest_messages(&a), digest_messages(&b));
        assert_eq!(digest_messages(&a)[0], "system");
        assert!(digest_messages(&a)[2].ends_with("|builtin:run_terminal"));
        assert_eq!(digest_messages(&a)[3], "tool:c1:exit_code=0");
        let mut c = a.clone();
        c[3] = ChatMessage::tool_result("c1", "exit_code=101\n");
        assert_ne!(
            fingerprint_of(&digest_messages(&a)),
            fingerprint_of(&digest_messages(&c))
        );
        // 子 agent 结果头部的 run id 每次不同，摘要中归一化为占位符。
        let sub = ChatMessage::tool_result(
            "s1",
            "[sub-agent 4955d7ec-c441-483f-9448-07ff22c132f7 (explore) Completed]\nsummary",
        );
        assert_eq!(
            digest_message(&sub),
            "tool:s1:[sub-agent <uuid> (explore) Completed]"
        );
    }

    #[tokio::test]
    async fn replays_in_order_and_reports_mismatch_position() {
        let msgs1 = vec![ChatMessage::system("s"), ChatMessage::user("q")];
        let msgs2 = vec![ChatMessage::system("s"), ChatMessage::user("other")];
        let client = ReplayModelClient::new(
            vec![
                rec(
                    1,
                    Some(digest_messages(&msgs1)),
                    vec![
                        RecordedChunk::Text { text: "hi".into() },
                        RecordedChunk::Done {
                            input_tokens: 3,
                            output_tokens: 1,
                        },
                    ],
                ),
                rec(
                    2,
                    Some(digest_messages(&msgs1)),
                    vec![RecordedChunk::Text { text: "x".into() }],
                ),
            ],
            true,
        );
        let mut s = client.chat_stream(&msgs1, &[], &cfg()).await.unwrap();
        let mut n = 0;
        while let Some(c) = s.next().await {
            c.unwrap();
            n += 1;
        }
        assert_eq!(n, 2);
        let err = client.chat_stream(&msgs2, &[], &cfg()).await.err().unwrap();
        assert!(err.to_string().contains("call 2"), "{err}");
        assert!(err.to_string().contains("message #1"), "{err}");
        match client.take_mismatch() {
            Some(EvalError::ReplayMismatch { call, position, .. }) => {
                assert_eq!((call, position), (2, 1));
            }
            other => panic!("unexpected {other:?}"),
        }
        let err = client.chat_stream(&msgs1, &[], &cfg()).await.err().unwrap();
        assert!(err.to_string().contains("exhausted"), "{err}");
    }

    #[tokio::test]
    async fn unsealed_records_replay_without_check_and_seal_fills_digest() {
        let msgs = vec![ChatMessage::system("s"), ChatMessage::user("q")];
        let client = ReplayModelClient::new(
            vec![rec(
                1,
                None,
                vec![RecordedChunk::Text { text: "ok".into() }],
            )],
            true,
        );
        let mut s = client.chat_stream(&msgs, &[], &cfg()).await.unwrap();
        assert!(s.next().await.is_some());
        let sealed = client.sealed_records();
        assert_eq!(sealed[0].digest, Some(digest_messages(&msgs)));
        assert!(sealed[0].fingerprint.is_some());
    }

    #[tokio::test]
    async fn recording_client_persists_every_call_and_reloads() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("replay").join("m.jsonl");
        let inner: Arc<dyn ModelClient> = Arc::new(ReplayModelClient::new(
            vec![
                rec(
                    1,
                    None,
                    vec![
                        RecordedChunk::ToolCall {
                            id: "c1".into(),
                            name: "builtin:read_file".into(),
                            arguments: serde_json::json!({"path": "a"}),
                        },
                        RecordedChunk::Done {
                            input_tokens: 10,
                            output_tokens: 2,
                        },
                    ],
                ),
                rec(
                    2,
                    None,
                    vec![RecordedChunk::Error {
                        message: "boom".into(),
                    }],
                ),
            ],
            true,
        ));
        let rec_client = RecordingModelClient::new(inner, path.clone());
        let msgs = vec![ChatMessage::user("q")];
        let mut s = rec_client.chat_stream(&msgs, &[], &cfg()).await.unwrap();
        while let Some(c) = s.next().await {
            c.unwrap();
        }
        assert!(rec_client.chat_stream(&msgs, &[], &cfg()).await.is_err());
        let loaded = load_replay(&path).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].call, 1);
        assert_eq!(loaded[0].digest.as_ref().unwrap(), &digest_messages(&msgs));
        assert!(matches!(
            loaded[0].chunks[0],
            RecordedChunk::ToolCall { .. }
        ));
        assert!(matches!(loaded[1].chunks[0], RecordedChunk::Error { .. }));
    }

    #[test]
    fn load_rejects_bad_lines_with_line_number() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("r.jsonl");
        std::fs::write(
            &p,
            "{\"call\":1,\"chunks\":[{\"type\":\"text\",\"text\":\"a\"}]}\n\nnot json\n",
        )
        .unwrap();
        let err = load_replay(&p).unwrap_err().to_string();
        assert!(err.contains("line 3"), "{err}");
    }
}
