//! Streamable HTTP 传输（MCP 2025-03-26）。
//!
//! - 每条 client → server 消息一次 `POST <url>`，`Accept: application/json, text/event-stream`；
//!   响应 `application/json` 为单条（或批量数组）JSON-RPC 消息，`text/event-stream` 为 SSE，
//!   每个 `data:` 一条消息；`202 Accepted` 表示通知 / 响应已收下（无正文）。
//! - `initialize` 响应头 `Mcp-Session-Id` 若存在则之后每个请求都带上；server 回 404 视为会话
//!   失效，传输关闭（hub 按重连策略重建会话）。后续请求附 `MCP-Protocol-Version`。
//! - 握手完成后 `GET <url>`（`Accept: text/event-stream`）建立长连接接收 server 主动通知
//!   （`tools/list_changed` 等）；server 回 405 = 不支持，不再尝试；连接断开按指数退避重连，
//!   带 `Last-Event-ID`；重连次数受 `reconnect_max_attempts` 约束。
//! - 鉴权：`auth = { type = "bearer", token_env }` → `Authorization: Bearer <env>`；`oauth` 或未配置
//!   auth 的 HTTP server 在 401 时走 MCP OAuth 2.1（PKCE + 浏览器回调，token 存 `{data_dir}/mcp-oauth/`）。
//!   自定义 `headers` 值支持 `${VAR}` 展开。
//!
//! 与 stdio 的差异：POST 失败（非 2xx）能立即回给调用方，不必等超时；响应体可能很大，
//! 与 stdio 相同受 [`MAX_FRAME_BYTES`](crate::client::MAX_FRAME_BYTES) 约束。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use laji_core::{validate_mcp_http_url, McpAuthConfig, McpServerConfig};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::StatusCode;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::client::{McpError, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use crate::oauth::{
    bearer_configured, challenge_from_401, ensure_access_token, oauth_enabled_for_config,
};
use crate::stdio::expand_env;
use crate::transport::{McpTransport, INCOMING_CHANNEL_CAPACITY};

const SESSION_HEADER: &str = "mcp-session-id";
const PROTOCOL_HEADER: &str = "mcp-protocol-version";
const LAST_EVENT_ID_HEADER: &str = "last-event-id";
const ACCEPT_BOTH: &str = "application/json, text/event-stream";
const ACCEPT_SSE: &str = "text/event-stream";

/// GET 长连接重连退避的上限。
const GET_BACKOFF_MAX: Duration = Duration::from_secs(30);

/// 增量 SSE 解码：按行拆分，`data:` 累积、空行分发、`id:` 记录以便重连带 `Last-Event-ID`。
/// `event:`、`retry:` 与注释行忽略——MCP 只用 `data` 承载 JSON-RPC。
#[derive(Debug, Default)]
pub struct SseDecoder {
    buf: String,
    data: Vec<String>,
    pub last_event_id: Option<String>,
}

impl SseDecoder {
    /// 喂入一段字节，返回本次完成的事件的 data（多行 data 以 `\n` 连接）。
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.push_str(&String::from_utf8_lossy(bytes));
        let mut out = Vec::new();
        while let Some(pos) = self.buf.find('\n') {
            let line: String = self.buf.drain(..=pos).collect();
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    out.push(std::mem::take(&mut self.data).join("\n"));
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            let (field, value) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (line, ""),
            };
            match field {
                "data" => self.data.push(value.to_string()),
                "id" => self.last_event_id = Some(value.to_string()),
                _ => {}
            }
        }
        out
    }

    /// 流结束时未以空行收尾的最后一个事件。
    pub fn finish(&mut self) -> Option<String> {
        if self.data.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.data).join("\n"))
        }
    }
}

struct OAuthState {
    auth_cfg: Option<McpAuthConfig>,
    access_token: Mutex<Option<String>>,
    flow_lock: tokio::sync::Mutex<()>,
    /// 用户点「连接 / 重连」时为 true；401 才打开 OAuth 浏览器。
    authorize_oauth: bool,
}

pub struct HttpTransport {
    server_name: String,
    /// 自引用（`Arc::new_cyclic`）：`initialized(&self)` 需要 `Arc<Self>` 才能 spawn GET 长连接。
    self_weak: std::sync::Weak<HttpTransport>,
    http: reqwest::Client,
    url: String,
    /// 每个请求都带的头：自定义 headers（不含 Authorization；OAuth token 动态注入）。
    static_headers: HeaderMap,
    oauth: Option<OAuthState>,
    session_id: Mutex<Option<String>>,
    /// `Some` 直到 close；spawn 出去的 SSE 任务持有 clone，流结束即释放。
    tx: Mutex<Option<mpsc::Sender<String>>>,
    closed: Arc<AtomicBool>,
    get_task: Mutex<Option<JoinHandle<()>>>,
    reconnect_max_attempts: u32,
    reconnect_backoff: Duration,
}

impl HttpTransport {
    /// 构造传输并返回入站通道；不发任何请求（握手由 client 触发）。
    /// bearer token 的环境变量缺失是配置 / 环境错误，直接失败。
    pub fn connect(
        cfg: &McpServerConfig,
        authorize_oauth: bool,
    ) -> Result<(Arc<Self>, mpsc::Receiver<String>), McpError> {
        validate_mcp_http_url(cfg.url.trim()).map_err(|e| McpError::Transport(e.to_string()))?;
        let mut static_headers = HeaderMap::new();
        for (k, v) in &cfg.headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| McpError::Transport(format!("header {k:?}: {e}")))?;
            let value = HeaderValue::from_str(&expand_env(v))
                .map_err(|e| McpError::Transport(format!("header {k:?} value: {e}")))?;
            static_headers.insert(name, value);
        }
        let mut oauth = None;
        if bearer_configured(cfg.auth.as_ref()) {
            let auth = cfg.auth.as_ref().expect("bearer_configured");
            let token = std::env::var(auth.token_env.trim()).map_err(|_| {
                McpError::Transport(format!(
                    "auth.token_env {} is not set in the daemon environment",
                    auth.token_env
                ))
            })?;
            let value = HeaderValue::from_str(&format!("Bearer {}", token.trim()))
                .map_err(|e| McpError::Transport(format!("bearer token: {e}")))?;
            static_headers.insert(AUTHORIZATION, value);
        } else if oauth_enabled_for_config(cfg.auth.as_ref()) {
            let mut initial_token = None;
            if let Ok(Some(stored)) = crate::oauth::load_tokens(&cfg.name) {
                if stored.is_access_valid(std::time::Duration::from_secs(60)) {
                    initial_token = Some(stored.access_token);
                }
            }
            oauth = Some(OAuthState {
                auth_cfg: cfg.auth.clone(),
                access_token: Mutex::new(initial_token),
                flow_lock: tokio::sync::Mutex::new(()),
                authorize_oauth,
            });
        } else if let Some(auth) = &cfg.auth {
            return Err(McpError::Transport(format!(
                "auth type {:?} is not supported",
                auth.kind
            )));
        }
        let http = reqwest::Client::builder()
            // 建连上限；SSE 长连接本身不设总超时。
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| McpError::Transport(format!("http client: {e}")))?;
        let (tx, rx) = mpsc::channel(INCOMING_CHANNEL_CAPACITY);
        let t = Arc::new_cyclic(|weak| Self {
            server_name: cfg.name.clone(),
            self_weak: weak.clone(),
            http,
            url: cfg.url.trim().to_string(),
            static_headers,
            oauth,
            session_id: Mutex::new(None),
            tx: Mutex::new(Some(tx)),
            closed: Arc::new(AtomicBool::new(false)),
            get_task: Mutex::new(None),
            reconnect_max_attempts: cfg.reconnect_max_attempts,
            reconnect_backoff: cfg.reconnect_backoff(),
        });
        Ok((t, rx))
    }

    pub fn session_id(&self) -> Option<String> {
        self.session_id.lock().ok().and_then(|g| g.clone())
    }

    fn sender(&self) -> Option<mpsc::Sender<String>> {
        self.tx.lock().ok().and_then(|g| g.clone())
    }

    fn request_headers(&self, accept: &'static str) -> HeaderMap {
        let mut h = self.static_headers.clone();
        h.insert(ACCEPT, HeaderValue::from_static(accept));
        h.insert(
            HeaderName::from_static(PROTOCOL_HEADER),
            HeaderValue::from_static(PROTOCOL_VERSION),
        );
        if let Some(oauth) = &self.oauth {
            if let Ok(g) = oauth.access_token.lock() {
                if let Some(token) = g.as_deref() {
                    if let Ok(v) = HeaderValue::from_str(&format!("Bearer {token}")) {
                        h.insert(AUTHORIZATION, v);
                    }
                }
            }
        }
        if let Some(sid) = self.session_id() {
            if let Ok(v) = HeaderValue::from_str(&sid) {
                h.insert(HeaderName::from_static(SESSION_HEADER), v);
            }
        }
        h
    }

    async fn run_oauth_from_401(&self, resp: &reqwest::Response) -> Result<(), McpError> {
        let oauth = self.oauth.as_ref().ok_or_else(|| {
            McpError::Transport("401 unauthorized and OAuth is not enabled".into())
        })?;
        let _guard = oauth.flow_lock.lock().await;
        let challenge = challenge_from_401(resp);
        let token = ensure_access_token(
            &self.http,
            &self.server_name,
            &self.url,
            oauth.auth_cfg.as_ref(),
            challenge,
        )
        .await?;
        if let Ok(mut g) = oauth.access_token.lock() {
            *g = Some(token);
        }
        Ok(())
    }

    /// 会话失效 / 主动关闭：置位、释放发送端（client 读任务随之结束）、停止 GET。
    fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut g) = self.tx.lock() {
            g.take();
        }
        if let Ok(mut g) = self.get_task.lock() {
            if let Some(h) = g.take() {
                h.abort();
            }
        }
    }

    /// 把一段 JSON（单条或批量数组）推入入站通道。
    async fn push_json(tx: &mpsc::Sender<String>, body: &str) -> bool {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return true;
        }
        if trimmed.starts_with('[') {
            match serde_json::from_str::<Vec<serde_json::Value>>(trimmed) {
                Ok(items) => {
                    for item in items {
                        if tx.send(item.to_string()).await.is_err() {
                            return false;
                        }
                    }
                    return true;
                }
                Err(_) => return tx.send(trimmed.to_string()).await.is_ok(),
            }
        }
        tx.send(trimmed.to_string()).await.is_ok()
    }

    /// 消费一个 SSE 响应体直到结束；返回是否仍应继续（false = 接收方已关闭）。
    async fn pump_sse(
        server: &str,
        resp: reqwest::Response,
        tx: &mpsc::Sender<String>,
        decoder: &mut SseDecoder,
    ) -> bool {
        let mut stream = resp.bytes_stream();
        while let Some(item) = stream.next().await {
            let chunk = match item {
                Ok(b) => b,
                Err(e) => {
                    debug!(server = %server, error = %e, "sse stream ended with error");
                    break;
                }
            };
            for data in decoder.feed(&chunk) {
                if data.len() > MAX_FRAME_BYTES {
                    warn!(server = %server, bytes = data.len(), "sse event exceeds frame limit; dropped");
                    continue;
                }
                if tx.send(data).await.is_err() {
                    return false;
                }
            }
        }
        if let Some(last) = decoder.finish() {
            if tx.send(last).await.is_err() {
                return false;
            }
        }
        true
    }

    /// GET 长连接：接收 server 主动消息；405 = 不支持；断开后退避重连。
    async fn get_loop(self: Arc<Self>) {
        let mut attempt = 0u32;
        let mut decoder = SseDecoder::default();
        loop {
            if self.closed.load(Ordering::Acquire) {
                return;
            }
            let Some(tx) = self.sender() else { return };
            let mut headers = self.request_headers(ACCEPT_SSE);
            if let Some(id) = &decoder.last_event_id {
                if let Ok(v) = HeaderValue::from_str(id) {
                    headers.insert(HeaderName::from_static(LAST_EVENT_ID_HEADER), v);
                }
            }
            match self.http.get(&self.url).headers(headers).send().await {
                Ok(resp) if resp.status() == StatusCode::METHOD_NOT_ALLOWED => {
                    debug!(server = %self.server_name, "server does not offer a GET event stream");
                    return;
                }
                Ok(resp)
                    if resp.status() == StatusCode::NOT_FOUND && self.session_id().is_some() =>
                {
                    warn!(server = %self.server_name, "session rejected on GET; closing transport");
                    self.shutdown();
                    return;
                }
                Ok(resp) if resp.status().is_success() => {
                    attempt = 0;
                    if !Self::pump_sse(&self.server_name, resp, &tx, &mut decoder).await {
                        return;
                    }
                    debug!(server = %self.server_name, "event stream closed by server");
                }
                Ok(resp) => {
                    debug!(server = %self.server_name, status = %resp.status(), "GET event stream refused");
                }
                Err(e) => {
                    debug!(server = %self.server_name, error = %e, "GET event stream failed");
                }
            }
            attempt += 1;
            if attempt > self.reconnect_max_attempts {
                debug!(server = %self.server_name, attempt, "event stream reconnect attempts exhausted");
                return;
            }
            let delay = self
                .reconnect_backoff
                .saturating_mul(1u32 << (attempt - 1).min(6))
                .min(GET_BACKOFF_MAX);
            tokio::time::sleep(delay).await;
        }
    }
}

#[async_trait]
impl McpTransport for HttpTransport {
    async fn send(&self, message: String) -> Result<(), McpError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(McpError::Closed);
        }
        let Some(tx) = self.sender() else {
            return Err(McpError::Closed);
        };
        let mut oauth_retried = false;
        let resp = loop {
            let mut headers = self.request_headers(ACCEPT_BOTH);
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            let resp = self
                .http
                .post(&self.url)
                .headers(headers)
                .body(message.clone())
                .send()
                .await
                .map_err(|e| McpError::Transport(format!("POST {}: {e}", self.url)))?;
            if resp.status() == StatusCode::UNAUTHORIZED && self.oauth.is_some() && !oauth_retried {
                let oauth = self.oauth.as_ref().expect("checked");
                if oauth.authorize_oauth {
                    self.run_oauth_from_401(&resp).await?;
                    oauth_retried = true;
                    continue;
                }
                return Err(McpError::NeedsAuth);
            }
            break resp;
        };
        let status = resp.status();

        if let Some(sid) = resp
            .headers()
            .get(SESSION_HEADER)
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(mut g) = self.session_id.lock() {
                if g.as_deref() != Some(sid) {
                    debug!(server = %self.server_name, "session id assigned");
                    *g = Some(sid.to_string());
                }
            }
        }

        if status == StatusCode::NOT_FOUND && self.session_id().is_some() {
            warn!(server = %self.server_name, "session expired (404); closing transport");
            self.shutdown();
            return Err(McpError::Closed);
        }
        if status == StatusCode::ACCEPTED || status == StatusCode::NO_CONTENT {
            return Ok(());
        }
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let body: String = body.chars().take(600).collect();
            return Err(McpError::Transport(format!(
                "POST {} -> http {}: {body}",
                self.url,
                status.as_u16()
            )));
        }
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type.starts_with("text/event-stream") {
            // 响应流可能持续到该请求的最终响应到达；不阻塞其它请求的发送。
            let server = self.server_name.clone();
            tokio::spawn(async move {
                let mut decoder = SseDecoder::default();
                Self::pump_sse(&server, resp, &tx, &mut decoder).await;
            });
            return Ok(());
        }
        let body = resp
            .text()
            .await
            .map_err(|e| McpError::Transport(format!("read response: {e}")))?;
        if body.len() > MAX_FRAME_BYTES {
            return Err(McpError::Protocol(format!(
                "response body {} bytes exceeds frame limit",
                body.len()
            )));
        }
        if !Self::push_json(&tx, &body).await {
            return Err(McpError::Closed);
        }
        Ok(())
    }

    async fn initialized(&self) {
        info!(server = %self.server_name, session = self.session_id().is_some(), "mcp http session initialized");
        if let Some(me) = self.self_weak.upgrade() {
            me.start_event_stream();
        }
    }

    fn close(&self) {
        self.shutdown();
    }
}

impl HttpTransport {
    /// 启动 GET 长连接（幂等）；握手完成时由 [`McpTransport::initialized`] 触发。
    pub fn start_event_stream(self: &Arc<Self>) {
        if let Ok(mut g) = self.get_task.lock() {
            if g.is_some() || self.closed.load(Ordering::Acquire) {
                return;
            }
            *g = Some(tokio::spawn(self.clone().get_loop()));
        }
    }
}

impl Drop for HttpTransport {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_decoder_handles_multiline_data_ids_comments_and_crlf() {
        let mut d = SseDecoder::default();
        let mut out =
            d.feed(b": comment\r\nevent: message\r\nid: 7\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\n");
        assert_eq!(out, vec!["{\"a\":\n1}".to_string()]);
        assert_eq!(d.last_event_id.as_deref(), Some("7"));
        // 跨 chunk 的行。
        out = d.feed(b"data: {\"b\"");
        assert!(out.is_empty());
        out = d.feed(b":2}\n\ndata:{\"c\":3}\n");
        assert_eq!(out, vec!["{\"b\":2}".to_string()]);
        assert_eq!(d.finish().as_deref(), Some("{\"c\":3}"));
        assert_eq!(d.finish(), None);
    }
}
