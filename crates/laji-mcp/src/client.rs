//! MCP client：一条传输之上的 JSON-RPC 会话。
//!
//! 与传输解耦：任何 [`McpTransport`] 实现（stdio / duplex 字节流、Streamable HTTP）都能构造
//! [`McpClient`]。生命周期：
//!
//! 1. [`McpClient::connect`] / [`McpClient::connect_with`]：起后台读任务 → `initialize`
//!    → `notifications/initialized` → `transport.initialized()`
//! 2. `list_tools` / `call_tool` / `list_resources` / `read_resource` / `list_prompts` / `get_prompt`
//! 3. Drop 或 [`McpClient::close`]：读任务中止，未完成请求收到 [`McpError::Closed`]
//!
//! 读任务负责：把响应派发给等待中的请求；回应 server 发来的 `ping`；对其它 server 请求
//! （`sampling/createMessage`、`roots/list` 等）返回 `METHOD_NOT_FOUND`——本 client 不向 MCP
//! server 暴露模型或文件系统，这是有意的能力边界；把 `notifications/*` 转成
//! [`ServerNotification`] 广播给订阅者（hub 据 `tools/list_changed` 触发热重载）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Mutex};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

pub use crate::jsonrpc::RpcError;
use crate::jsonrpc::{Classified, Incoming, Notification, Request, Response, METHOD_NOT_FOUND};
use crate::transport::{McpTransport, StreamTransport};

/// 我们实现的协议版本；server 返回不同版本时按其版本继续（当前用到的方法在各版本间兼容）。
pub const PROTOCOL_VERSION: &str = "2025-03-26";

/// 单条消息上限。MCP 工具输出可能很大，但 stdio 无背压，必须有硬上限防止 OOM。
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// 分页上限：防御返回同一 cursor 的错误实现。
const MAX_PAGES: usize = 64;

/// 通知广播容量；订阅者落后只会丢掉重复的 list_changed，不影响正确性（刷新是幂等的）。
const NOTIFICATION_CAPACITY: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("transport: {0}")]
    Transport(String),
    #[error(transparent)]
    Rpc(#[from] RpcError),
    #[error("request timed out after {0:?}")]
    Timeout(Duration),
    #[error("connection closed")]
    Closed,
    #[error("protocol: {0}")]
    Protocol(String),
    /// HTTP 401 且未允许交互式 OAuth（须用户点「连接」并 `authorize`）。
    #[error("needs authentication")]
    NeedsAuth,
}

impl McpError {
    /// server 不支持某方法（`-32601`）：可选能力缺失，调用方按「空列表」处理。
    pub fn is_method_not_found(&self) -> bool {
        matches!(self, McpError::Rpc(e) if e.code == METHOD_NOT_FOUND)
    }

    pub fn is_needs_auth(&self) -> bool {
        matches!(self, McpError::NeedsAuth)
    }
}

type Pending = HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>;

/// server → client 的通知，按 MCP 方法名分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerNotification {
    ToolsListChanged,
    ResourcesListChanged,
    PromptsListChanged,
    /// 其它通知（`notifications/progress`、`notifications/message` 等），只保留方法名。
    Other(String),
}

impl ServerNotification {
    fn from_method(method: &str) -> Self {
        match method {
            "notifications/tools/list_changed" => Self::ToolsListChanged,
            "notifications/resources/list_changed" => Self::ResourcesListChanged,
            "notifications/prompts/list_changed" => Self::PromptsListChanged,
            other => Self::Other(other.to_string()),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ServerInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
}

/// `initialize` 返回的 `capabilities`；只解析我们会用到的开关。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ServerCapabilities {
    #[serde(default)]
    pub tools: Option<Value>,
    #[serde(default)]
    pub resources: Option<Value>,
    #[serde(default)]
    pub prompts: Option<Value>,
}

impl ServerCapabilities {
    pub fn has_tools(&self) -> bool {
        self.tools.is_some()
    }
    pub fn has_resources(&self) -> bool {
        self.resources.is_some()
    }
    pub fn has_prompts(&self) -> bool {
        self.prompts.is_some()
    }
}

/// `tools/list` 返回的单个工具。
#[derive(Debug, Clone, Deserialize)]
pub struct RemoteTool {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// JSON Schema；缺失时按「无参数对象」处理。
    #[serde(rename = "inputSchema", default = "empty_object_schema")]
    pub input_schema: Value,
    #[serde(default)]
    pub annotations: Option<ToolAnnotations>,
}

fn empty_object_schema() -> Value {
    json!({ "type": "object", "properties": {} })
}

/// MCP 2025-03-26 工具注解；均为 server 自报的提示，是否采信由配置决定。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ToolAnnotations {
    #[serde(rename = "readOnlyHint", default)]
    pub read_only_hint: Option<bool>,
    #[serde(rename = "destructiveHint", default)]
    pub destructive_hint: Option<bool>,
}

/// `resources/list` 条目。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct RemoteResource {
    pub uri: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "mimeType", default)]
    pub mime_type: Option<String>,
}

/// `resources/templates/list` 条目（RFC 6570 URI 模板）。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct RemoteResourceTemplate {
    #[serde(rename = "uriTemplate")]
    pub uri_template: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "mimeType", default)]
    pub mime_type: Option<String>,
}

/// `resources/read` 返回的单个内容块；`text` 与 `blob`（base64）二选一。
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ResourceContents {
    #[serde(default)]
    pub uri: String,
    #[serde(rename = "mimeType", default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub blob: Option<String>,
}

impl ResourceContents {
    /// 进入 LLM 上下文的渲染：文本原样；二进制只留类型与大小。
    pub fn render_text(&self) -> String {
        let mime = self
            .mime_type
            .as_deref()
            .unwrap_or("application/octet-stream");
        match (&self.text, &self.blob) {
            (Some(t), _) => format!("[resource {} ({mime})]\n{t}", self.uri),
            (None, Some(b)) => format!("[resource {} ({mime}) {} base64 bytes]", self.uri, b.len()),
            (None, None) => format!("[resource {} (empty)]", self.uri),
        }
    }
}

/// `prompts/list` 条目。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct RemotePrompt {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub arguments: Vec<PromptArgument>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PromptArgument {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
}

/// `prompts/get` 结果。
#[derive(Debug, Clone, Deserialize, Default)]
pub struct PromptResult {
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub messages: Vec<PromptMessage>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PromptMessage {
    /// `user` | `assistant`。
    pub role: String,
    pub content: ContentBlock,
}

impl PromptMessage {
    pub fn render_text(&self) -> String {
        CallResult {
            content: vec![self.content.clone()],
            is_error: false,
        }
        .render_text()
    }
}

/// `tools/call` 结果。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CallResult {
    #[serde(default)]
    pub content: Vec<ContentBlock>,
    #[serde(rename = "isError", default)]
    pub is_error: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum ContentBlock {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "image")]
    Image {
        #[serde(default)]
        data: String,
        #[serde(rename = "mimeType", default)]
        mime_type: String,
    },
    #[serde(rename = "audio")]
    Audio {
        #[serde(default)]
        data: String,
        #[serde(rename = "mimeType", default)]
        mime_type: String,
    },
    #[serde(rename = "resource")]
    Resource {
        #[serde(default)]
        resource: Value,
    },
    #[serde(other)]
    Other,
}

impl CallResult {
    /// 渲染为进入 LLM 上下文的纯文本：文本块原样；二进制块只留类型与大小，
    /// base64 正文对模型无意义且极耗 token。
    pub fn render_text(&self) -> String {
        let mut out = String::new();
        for block in &self.content {
            if !out.is_empty() {
                out.push('\n');
            }
            match block {
                ContentBlock::Text { text } => out.push_str(text),
                ContentBlock::Image { data, mime_type } => {
                    out.push_str(&format!("[image {mime_type} {} base64 bytes]", data.len()))
                }
                ContentBlock::Audio { data, mime_type } => {
                    out.push_str(&format!("[audio {mime_type} {} base64 bytes]", data.len()))
                }
                ContentBlock::Resource { resource } => {
                    let uri = resource.get("uri").and_then(Value::as_str).unwrap_or("");
                    match resource.get("text").and_then(Value::as_str) {
                        Some(t) => out.push_str(&format!("[resource {uri}]\n{t}")),
                        None => out.push_str(&format!("[resource {uri} (binary)]")),
                    }
                }
                ContentBlock::Other => out.push_str("[unsupported content block]"),
            }
        }
        out
    }
}

pub struct McpClient {
    server_name: String,
    transport: Arc<dyn McpTransport>,
    pending: Arc<Mutex<Pending>>,
    next_id: AtomicU64,
    closed: watch::Receiver<bool>,
    closed_tx: watch::Sender<bool>,
    reader: JoinHandle<()>,
    timeout: Duration,
    server_info: ServerInfo,
    capabilities: ServerCapabilities,
    notifications: broadcast::Sender<ServerNotification>,
}

impl McpClient {
    /// 字节流便捷入口：stdio 子进程与测试用 duplex。
    pub async fn connect<R, W>(
        server_name: impl Into<String>,
        reader: R,
        writer: W,
        timeout: Duration,
    ) -> Result<Self, McpError>
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let server_name = server_name.into();
        let (transport, incoming) = StreamTransport::new(&server_name, reader, writer);
        Self::connect_with(server_name, transport, incoming, timeout).await
    }

    /// 在任意传输上建立会话并完成 MCP 握手。`server_name` 只用于日志与工具命名。
    pub async fn connect_with(
        server_name: impl Into<String>,
        transport: Arc<dyn McpTransport>,
        incoming: mpsc::Receiver<String>,
        timeout: Duration,
    ) -> Result<Self, McpError> {
        let server_name = server_name.into();
        let pending: Arc<Mutex<Pending>> = Arc::default();
        let (closed_tx, closed) = watch::channel(false);
        let (notifications, _) = broadcast::channel(NOTIFICATION_CAPACITY);

        let reader = tokio::spawn(read_loop(
            server_name.clone(),
            incoming,
            transport.clone(),
            pending.clone(),
            closed_tx.clone(),
            notifications.clone(),
        ));

        let mut me = Self {
            server_name,
            transport,
            pending,
            next_id: AtomicU64::new(1),
            closed,
            closed_tx,
            reader,
            timeout,
            server_info: ServerInfo::default(),
            capabilities: ServerCapabilities::default(),
            notifications,
        };

        let init = me
            .request(
                "initialize",
                Some(json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {
                        "name": "laji",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                })),
            )
            .await?;
        me.server_info = init
            .get("serverInfo")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| McpError::Protocol(format!("serverInfo: {e}")))?
            .unwrap_or_default();
        me.capabilities = init
            .get("capabilities")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| McpError::Protocol(format!("capabilities: {e}")))?
            .unwrap_or_default();
        if let Some(v) = init.get("protocolVersion").and_then(Value::as_str) {
            if v != PROTOCOL_VERSION {
                debug!(server = %me.server_name, server_version = v, "protocol version differs from ours");
            }
        }
        me.notify("notifications/initialized", None).await?;
        me.transport.initialized().await;
        Ok(me)
    }

    pub fn server_name(&self) -> &str {
        &self.server_name
    }

    pub fn server_info(&self) -> &ServerInfo {
        &self.server_info
    }

    pub fn capabilities(&self) -> &ServerCapabilities {
        &self.capabilities
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    /// 等待会话关闭（server 断连 / 主动 close）；已关闭立即返回。
    pub async fn closed(&self) {
        let mut rx = self.closed.clone();
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    /// 订阅 server 通知；每个订阅者收到自订阅起的全部通知。
    pub fn subscribe_notifications(&self) -> broadcast::Receiver<ServerNotification> {
        self.notifications.subscribe()
    }

    /// 跟随 `nextCursor` 分页，把每页的 `key` 数组拼起来。
    async fn list_paged<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        key: &str,
    ) -> Result<Vec<T>, McpError> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let params = cursor.as_ref().map(|c| json!({ "cursor": c }));
            let page = self.request(method, params).await?;
            let batch: Vec<T> = page
                .get(key)
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| McpError::Protocol(format!("{method}: {e}")))?
                .unwrap_or_default();
            out.extend(batch);
            match page.get("nextCursor").and_then(Value::as_str) {
                Some(next) if !next.is_empty() && Some(next) != cursor.as_deref() => {
                    cursor = Some(next.to_string());
                }
                _ => return Ok(out),
            }
        }
        warn!(server = %self.server_name, method, "pagination exceeded {MAX_PAGES} pages; truncating");
        Ok(out)
    }

    /// 拉取全部工具（跟随 `nextCursor` 分页）。
    pub async fn list_tools(&self) -> Result<Vec<RemoteTool>, McpError> {
        self.list_paged("tools/list", "tools").await
    }

    pub async fn call_tool(&self, name: &str, arguments: Value) -> Result<CallResult, McpError> {
        let result = self
            .request(
                "tools/call",
                Some(json!({ "name": name, "arguments": arguments })),
            )
            .await?;
        serde_json::from_value(result).map_err(|e| McpError::Protocol(format!("tools/call: {e}")))
    }

    /// `resources/list`；server 无 resources 能力或不支持该方法 → 空列表。
    pub async fn list_resources(&self) -> Result<Vec<RemoteResource>, McpError> {
        if !self.capabilities.has_resources() {
            return Ok(Vec::new());
        }
        match self.list_paged("resources/list", "resources").await {
            Err(e) if e.is_method_not_found() => Ok(Vec::new()),
            other => other,
        }
    }

    /// `resources/templates/list`；不支持 → 空列表。
    pub async fn list_resource_templates(&self) -> Result<Vec<RemoteResourceTemplate>, McpError> {
        if !self.capabilities.has_resources() {
            return Ok(Vec::new());
        }
        match self
            .list_paged("resources/templates/list", "resourceTemplates")
            .await
        {
            Err(e) if e.is_method_not_found() => Ok(Vec::new()),
            other => other,
        }
    }

    pub async fn read_resource(&self, uri: &str) -> Result<Vec<ResourceContents>, McpError> {
        let result = self
            .request("resources/read", Some(json!({ "uri": uri })))
            .await?;
        result
            .get("contents")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| McpError::Protocol(format!("resources/read: {e}")))
            .map(Option::unwrap_or_default)
    }

    /// `prompts/list`；server 无 prompts 能力或不支持 → 空列表。
    pub async fn list_prompts(&self) -> Result<Vec<RemotePrompt>, McpError> {
        if !self.capabilities.has_prompts() {
            return Ok(Vec::new());
        }
        match self.list_paged("prompts/list", "prompts").await {
            Err(e) if e.is_method_not_found() => Ok(Vec::new()),
            other => other,
        }
    }

    pub async fn get_prompt(
        &self,
        name: &str,
        arguments: &std::collections::BTreeMap<String, String>,
    ) -> Result<PromptResult, McpError> {
        let result = self
            .request(
                "prompts/get",
                Some(json!({ "name": name, "arguments": arguments })),
            )
            .await?;
        serde_json::from_value(result).map_err(|e| McpError::Protocol(format!("prompts/get: {e}")))
    }

    /// 发送请求并等待响应；超时后清理 pending 项，迟到的响应会被读任务丢弃。
    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, McpError> {
        if self.is_closed() {
            return Err(McpError::Closed);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let line = serde_json::to_string(&Request::new(id, method, params))
            .map_err(|e| McpError::Protocol(e.to_string()))?;
        if let Err(e) = self.transport.send(line).await {
            self.pending.lock().await.remove(&id);
            return Err(e);
        }

        match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(Ok(v))) => Ok(v),
            Ok(Ok(Err(e))) => Err(McpError::Rpc(e)),
            Ok(Err(_)) => Err(McpError::Closed),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(McpError::Timeout(self.timeout))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), McpError> {
        let line = serde_json::to_string(&Notification::new(method, params))
            .map_err(|e| McpError::Protocol(e.to_string()))?;
        self.transport.send(line).await
    }

    /// 主动关闭：中止读任务、关闭传输并唤醒所有等待者。
    pub async fn close(&self) {
        let _ = self.closed_tx.send(true);
        self.reader.abort();
        self.transport.close();
        self.pending.lock().await.clear();
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        let _ = self.closed_tx.send(true);
        self.reader.abort();
        self.transport.close();
    }
}

async fn read_loop(
    server: String,
    mut incoming: mpsc::Receiver<String>,
    transport: Arc<dyn McpTransport>,
    pending: Arc<Mutex<Pending>>,
    closed: watch::Sender<bool>,
    notifications: broadcast::Sender<ServerNotification>,
) {
    while let Some(line) = incoming.recv().await {
        if line.trim().is_empty() {
            continue;
        }
        let msg: Incoming = match serde_json::from_str(&line) {
            Ok(m) => m,
            Err(e) => {
                // 非 JSON 行多半是 server 误把日志写到 stdout；跳过而不是断连。
                debug!(server = %server, error = %e, "skipping non-JSON line");
                continue;
            }
        };
        match msg.classify() {
            Classified::Response { id, result } => {
                let Some(id) = id.as_u64() else {
                    debug!(server = %server, ?id, "response with non-numeric id ignored");
                    continue;
                };
                if let Some(tx) = pending.lock().await.remove(&id) {
                    let _ = tx.send(result);
                } else {
                    debug!(server = %server, id, "late or unknown response ignored");
                }
            }
            Classified::ServerRequest { id, method, .. } => {
                let resp = if method == "ping" {
                    Response::ok(id, json!({}))
                } else {
                    debug!(server = %server, %method, "server request not supported");
                    Response::err(id, METHOD_NOT_FOUND, format!("unsupported: {method}"))
                };
                if let Ok(line) = serde_json::to_string(&resp) {
                    if let Err(e) = transport.send(line).await {
                        warn!(server = %server, error = %e, "cannot answer server request");
                        break;
                    }
                }
            }
            Classified::Notification { method, .. } => {
                debug!(server = %server, %method, "notification");
                let _ = notifications.send(ServerNotification::from_method(&method));
            }
            Classified::Malformed => {
                debug!(server = %server, "malformed message ignored");
            }
        }
    }
    let _ = closed.send(true);
    // 唤醒所有等待者：drop sender 让 rx 得到 RecvError → McpError::Closed。
    pending.lock().await.clear();
}
