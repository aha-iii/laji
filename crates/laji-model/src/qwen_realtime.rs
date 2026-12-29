//! Alibaba Cloud Bailian / DashScope Qwen-Omni-Realtime WebSocket adapter.
//!
//! Protocol:
//!   `wss://<host>/api-ws/v1/realtime?model=<model_id>`
//!
//! Performance design (zero-latency turn startup, zero history bloat):
//! - Maintains a background pre-warmed pool of ready WebSocket sessions keyed by
//!   `(ws_url, key_hash, instructions_hash)`.
//! - Each ready session has already completed TCP + TLS + HTTP Upgrade +
//!   `session.created` + `session.update` (+ one 100 ms silent PCM16 frame to
//!   unlock image input on Bailian).
//! - When a turn takes a ready session, it spawns a background task to warm the
//!   next one while the current turn streams. That eliminates ~200–350 ms of
//!   per-round handshake overhead without accumulating server-side history.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use laji_core::{
    AgentError, AgentResult, ChatMessage, ContentPart, ImageSource, ModelChunk, ModelConfig,
    ModelStream, Role, TokenUsage, ToolDefinition, STREAM_CUT_PREFIX,
};
use rand::RngCore;
use rustls::pki_types::ServerName;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex};
use tokio_rustls::TlsConnector;
use tokio_stream::wrappers::ReceiverStream;
use url::Url;

use crate::retry::ProviderError;

/// 100 ms of silent PCM16 mono @ 16 kHz (1600 samples = 3200 bytes).
const SILENT_PCM16_100MS: [u8; 3200] = [0u8; 3200];

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const EVENT_TIMEOUT: Duration = Duration::from_secs(60);
const POOL_MAX_AGE: Duration = Duration::from_secs(45);
const POOL_MAX_KEYS: usize = 4;

trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}

struct WsClient {
    io: Box<dyn AsyncStream>,
    buf: Vec<u8>,
}

struct PooledSession {
    ws: WsClient,
    created_at: Instant,
    audio_unlocked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PoolKey {
    url: String,
    key_hash: [u8; 32],
    instructions_hash: [u8; 32],
}

impl PoolKey {
    fn new(url: &Url, api_key: Option<&str>, instructions: &str) -> Self {
        let mut kh = Sha256::new();
        kh.update(api_key.unwrap_or("").as_bytes());
        let mut ih = Sha256::new();
        ih.update(instructions.as_bytes());
        Self {
            url: url.as_str().to_owned(),
            key_hash: kh.finalize().into(),
            instructions_hash: ih.finalize().into(),
        }
    }
}

type SessionPool = Mutex<HashMap<PoolKey, Vec<PooledSession>>>;

fn pool() -> &'static SessionPool {
    static POOL: OnceLock<SessionPool> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn warming() -> &'static Mutex<HashMap<PoolKey, Instant>> {
    static WARMING: OnceLock<Mutex<HashMap<PoolKey, Instant>>> = OnceLock::new();
    WARMING.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn take_pooled(key: &PoolKey) -> Option<PooledSession> {
    let mut guard = pool().lock().await;
    let list = guard.get_mut(key)?;
    while let Some(s) = list.pop() {
        if s.created_at.elapsed() < POOL_MAX_AGE {
            return Some(s);
        }
    }
    None
}

async fn put_pooled(key: PoolKey, session: PooledSession) {
    let mut guard = pool().lock().await;
    if guard.len() >= POOL_MAX_KEYS && !guard.contains_key(&key) {
        if let Some(oldest) = guard.keys().next().cloned() {
            guard.remove(&oldest);
        }
    }
    let list = guard.entry(key).or_default();
    list.retain(|s| s.created_at.elapsed() < POOL_MAX_AGE);
    if list.is_empty() {
        list.push(session);
    }
}

fn schedule_prewarm(ws_url: Url, api_key: Option<String>, instructions: String, key: PoolKey) {
    tokio::spawn(async move {
        {
            let mut w = warming().lock().await;
            if let Some(ts) = w.get(&key) {
                if ts.elapsed() < Duration::from_secs(10) {
                    return;
                }
            }
            w.insert(key.clone(), Instant::now());
        }
        {
            let guard = pool().lock().await;
            if guard
                .get(&key)
                .map(|v| v.iter().any(|s| s.created_at.elapsed() < POOL_MAX_AGE))
                .unwrap_or(false)
            {
                let mut w = warming().lock().await;
                w.remove(&key);
                return;
            }
        }
        if let Ok(session) = open_ready_session(&ws_url, api_key.as_deref(), &instructions).await {
            put_pooled(key.clone(), session).await;
        }
        let mut w = warming().lock().await;
        w.remove(&key);
    });
}

impl WsClient {
    async fn connect(ws_url: &Url, api_key: Option<&str>) -> Result<Self, ProviderError> {
        let scheme = ws_url.scheme();
        let use_tls = match scheme {
            "wss" | "https" => true,
            "ws" | "http" => false,
            other => {
                return Err(ProviderError::Request(format!(
                    "unsupported qwen_realtime URL scheme: {other}"
                )));
            }
        };
        let host = ws_url
            .host_str()
            .ok_or_else(|| ProviderError::Request("qwen_realtime URL missing host".into()))?
            .to_owned();
        let port = ws_url.port().unwrap_or(if use_tls { 443 } else { 80 });
        let addr = format!("{host}:{port}");

        let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addr))
            .await
            .map_err(|_| ProviderError::Transport(format!("ws connect timeout: {addr}")))?
            .map_err(|e| ProviderError::Transport(format!("ws tcp connect failed ({addr}): {e}")))?;
        let _ = tcp.set_nodelay(true);

        let mut io: Box<dyn AsyncStream> = if use_tls {
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let tls_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(|e| ProviderError::Transport(format!("tls config error: {e}")))?
            .with_root_certificates(roots)
            .with_no_client_auth();
            let connector = TlsConnector::from(Arc::new(tls_cfg));
            let server_name = ServerName::try_from(host.clone())
                .map_err(|e| ProviderError::Request(format!("invalid tls server name: {e}")))?;
            let tls = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp))
                .await
                .map_err(|_| ProviderError::Transport(format!("ws tls timeout: {addr}")))?
                .map_err(|e| ProviderError::Transport(format!("ws tls handshake failed: {e}")))?;
            Box::new(tls)
        } else {
            Box::new(tcp)
        };

        let mut nonce = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut nonce);
        let ws_key = BASE64.encode(nonce);

        let mut path_and_query = ws_url.path().to_owned();
        if path_and_query.is_empty() {
            path_and_query.push('/');
        }
        if let Some(q) = ws_url.query() {
            path_and_query.push('?');
            path_and_query.push_str(q);
        }

        let host_hdr = if (use_tls && port == 443) || (!use_tls && port == 80) {
            host.clone()
        } else {
            format!("{host}:{port}")
        };

        let mut req = format!(
            "GET {path_and_query} HTTP/1.1\r\n\
             Host: {host_hdr}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: {ws_key}\r\n\
             Sec-WebSocket-Version: 13\r\n"
        );
        if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
            req.push_str(&format!("Authorization: Bearer {key}\r\n"));
        }
        req.push_str("\r\n");

        io.write_all(req.as_bytes())
            .await
            .map_err(|e| ProviderError::Transport(format!("ws handshake send failed: {e}")))?;
        io.flush()
            .await
            .map_err(|e| ProviderError::Transport(format!("ws handshake flush failed: {e}")))?;

        let mut buf = Vec::with_capacity(4096);
        let header_end = loop {
            if let Some(pos) = find_header_end(&buf) {
                break pos;
            }
            if buf.len() > 32 * 1024 {
                return Err(ProviderError::Request("ws handshake header too large".into()));
            }
            let mut tmp = [0u8; 2048];
            let n = tokio::time::timeout(CONNECT_TIMEOUT, io.read(&mut tmp))
                .await
                .map_err(|_| ProviderError::Transport("ws handshake read timeout".into()))?
                .map_err(|e| ProviderError::Transport(format!("ws handshake read failed: {e}")))?;
            if n == 0 {
                return Err(ProviderError::Transport("ws closed during handshake".into()));
            }
            buf.extend_from_slice(&tmp[..n]);
        };

        let header = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let status_line = header.lines().next().unwrap_or("");
        if !status_line.contains(" 101 ") && !status_line.ends_with(" 101") {
            let status = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(502);
            let rest = String::from_utf8_lossy(&buf[header_end + 4..]);
            return Err(ProviderError::Http {
                status,
                body: format!("ws upgrade failed: {status_line} {}", rest.trim()),
                retry_after: None,
            });
        }

        let remaining = buf.split_off(header_end + 4);
        Ok(Self { io, buf: remaining })
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | (opcode & 0x0F));
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        let mut mask = [0u8; 4];
        rand::thread_rng().fill_bytes(&mut mask);
        frame.extend_from_slice(&mask);
        for (i, b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i % 4]);
        }
        self.io
            .write_all(&frame)
            .await
            .map_err(|e| format!("ws write failed: {e}"))?;
        self.io
            .flush()
            .await
            .map_err(|e| format!("ws flush failed: {e}"))
    }

    async fn send_json(&mut self, value: &Value) -> Result<(), String> {
        let bytes = serde_json::to_vec(value).map_err(|e| format!("json encode failed: {e}"))?;
        self.send_frame(0x1, &bytes).await
    }

    async fn read_exact_buffered(&mut self, n: usize) -> Result<Vec<u8>, String> {
        while self.buf.len() < n {
            let mut tmp = [0u8; 8192];
            let read = tokio::time::timeout(EVENT_TIMEOUT, self.io.read(&mut tmp))
                .await
                .map_err(|_| "ws read timeout".to_string())?
                .map_err(|e| format!("ws read failed: {e}"))?;
            if read == 0 {
                return Err(format!("{STREAM_CUT_PREFIX} ws unexpected EOF"));
            }
            self.buf.extend_from_slice(&tmp[..read]);
        }
        let out = self.buf[..n].to_vec();
        self.buf.drain(..n);
        Ok(out)
    }

    async fn recv_text(&mut self) -> Result<Option<String>, String> {
        let mut acc: Vec<u8> = Vec::new();
        loop {
            let h = self.read_exact_buffered(2).await?;
            let fin = (h[0] & 0x80) != 0;
            let opcode = h[0] & 0x0F;
            let masked = (h[1] & 0x80) != 0;
            let mut plen = (h[1] & 0x7F) as u64;
            if plen == 126 {
                let ext = self.read_exact_buffered(2).await?;
                plen = u16::from_be_bytes([ext[0], ext[1]]) as u64;
            } else if plen == 127 {
                let ext = self.read_exact_buffered(8).await?;
                plen = u64::from_be_bytes([
                    ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7],
                ]);
            }
            if plen > 16 * 1024 * 1024 {
                return Err("ws frame too large".into());
            }
            let mask = if masked {
                Some(self.read_exact_buffered(4).await?)
            } else {
                None
            };
            let mut data = self.read_exact_buffered(plen as usize).await?;
            if let Some(m) = mask {
                for (i, b) in data.iter_mut().enumerate() {
                    *b ^= m[i % 4];
                }
            }
            match opcode {
                0x8 => return Ok(None), // Close
                0x9 => {
                    let _ = self.send_frame(0xA, &data).await;
                }
                0xA => {} // Pong
                0x1 => {
                    acc = data;
                    if fin {
                        let text = String::from_utf8(acc)
                            .map_err(|e| format!("ws invalid utf8 text frame: {e}"))?;
                        return Ok(Some(text));
                    }
                }
                0x0 => {
                    acc.extend_from_slice(&data);
                    if fin {
                        let text = String::from_utf8(acc)
                            .map_err(|e| format!("ws invalid utf8 continuation frame: {e}"))?;
                        return Ok(Some(text));
                    }
                }
                _ => {}
            }
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn resolve_ws_url(base_url: &str, model_id: &str) -> Result<Url, ProviderError> {
    let raw = if base_url.trim().is_empty() {
        "wss://dashscope.aliyuncs.com/api-ws/v1/realtime"
    } else {
        base_url.trim()
    };
    let normalized = if let Some(rest) = raw.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = raw.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        raw.to_owned()
    };
    let mut url = Url::parse(&normalized)
        .map_err(|e| ProviderError::Request(format!("invalid qwen_realtime base_url: {e}")))?;

    if url.path().trim_end_matches('/').is_empty()
        || url.path().trim_end_matches('/').ends_with("/compatible-mode/v1")
    {
        url.set_path("/api-ws/v1/realtime");
    }

    let has_model = url.query_pairs().any(|(k, _)| k == "model");
    if !has_model {
        url.query_pairs_mut().append_pair("model", model_id);
    }
    Ok(url)
}

fn extract_prompt(messages: &[ChatMessage]) -> (String, String, Vec<String>) {
    let mut system_parts = Vec::new();
    let mut text_parts = Vec::new();
    let mut images = Vec::new();

    for msg in messages {
        match msg.role {
            Role::System => {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.trim().to_owned());
                }
            }
            Role::User | Role::Assistant | Role::Tool => {
                let prefix = match msg.role {
                    Role::Assistant => "Assistant: ",
                    Role::Tool => "Tool: ",
                    _ => "",
                };
                if !msg.content.trim().is_empty() {
                    text_parts.push(format!("{prefix}{}", msg.content.trim()));
                }
                for part in &msg.parts {
                    match part {
                        ContentPart::Text { text } => {
                            if !text.trim().is_empty() {
                                text_parts.push(format!("{prefix}{}", text.trim()));
                            }
                        }
                        ContentPart::Image {
                            source: ImageSource::InlineBase64 { data },
                            ..
                        } => {
                            if !data.trim().is_empty() {
                                images.push(data.trim().to_owned());
                            }
                        }
                        ContentPart::Image {
                            source: ImageSource::WorkspacePath { .. },
                            ..
                        } => {}
                    }
                }
            }
        }
    }

    (system_parts.join("\n\n"), text_parts.join("\n\n"), images)
}

fn parse_usage(ev: &Value) -> TokenUsage {
    let u = ev.get("response").and_then(|r| r.get("usage"));
    let input_tokens = u
        .and_then(|u| u.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let output_tokens = u
        .and_then(|u| u.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    TokenUsage {
        input_tokens,
        output_tokens,
        ..TokenUsage::default()
    }
}

fn extract_error_message(v: &Value, raw: &str) -> Option<String> {
    let t = v.get("type").and_then(Value::as_str).unwrap_or("");
    let has_code = v.get("code").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    if t == "error" || (t.is_empty() && has_code) {
        let code = v
            .get("code")
            .or_else(|| v.get("error").and_then(|e| e.get("code")))
            .and_then(Value::as_str);
        let msg = v
            .get("message")
            .or_else(|| v.get("error").and_then(|e| e.get("message")))
            .and_then(Value::as_str)
            .unwrap_or(raw);
        return Some(match code {
            Some(c) if !c.is_empty() => format!("{c}: {msg}"),
            _ => msg.to_owned(),
        });
    }
    None
}

async fn open_ready_session(
    ws_url: &Url,
    api_key: Option<&str>,
    instructions: &str,
) -> Result<PooledSession, ProviderError> {
    let mut ws = WsClient::connect(ws_url, api_key).await?;

    // 1. Wait for `session.created` (skipping optional `openrouter.session.started`)
    loop {
        match ws.recv_text().await {
            Ok(Some(raw)) => {
                let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
                let t = v.get("type").and_then(Value::as_str).unwrap_or("");
                if t == "session.created" {
                    break;
                }
                if t == "openrouter.session.started" {
                    continue;
                }
                let msg = extract_error_message(&v, raw.as_str()).unwrap_or_else(|| {
                    v.get("message")
                        .or_else(|| v.get("error").and_then(|e| e.get("message")))
                        .and_then(Value::as_str)
                        .unwrap_or(raw.as_str())
                        .to_owned()
                });
                return Err(ProviderError::Request(format!(
                    "realtime expected session.created, got {t}: {msg}"
                )));
            }
            Ok(None) => {
                return Err(ProviderError::Transport(
                    "realtime closed before session.created".into(),
                ));
            }
            Err(e) => return Err(ProviderError::Transport(e)),
        }
    }

    let is_openrouter = ws_url.host_str().is_some_and(|h| h.contains("openrouter.ai"));

    // 2. Send `session.update`
    let mut session_obj = if is_openrouter {
        json!({ "type": "realtime" })
    } else {
        json!({
            "modalities": ["text"],
            "turn_detection": Value::Null,
        })
    };
    if !instructions.is_empty() {
        session_obj["instructions"] = Value::String(instructions.to_owned());
    }
    ws.send_json(&json!({
        "event_id": "evt_session_update",
        "type": "session.update",
        "session": session_obj,
    }))
    .await
    .map_err(ProviderError::Transport)?;

    loop {
        match ws.recv_text().await {
            Ok(Some(raw)) => {
                let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
                if let Some(msg) = extract_error_message(&v, raw.as_str()) {
                    return Err(ProviderError::Request(format!(
                        "realtime session.update error: {msg}"
                    )));
                }
                match v.get("type").and_then(Value::as_str).unwrap_or("") {
                    "session.updated" => break,
                    "openrouter.session.started" => continue,
                    _ => {}
                }
            }
            Ok(None) => {
                return Err(ProviderError::Transport(
                    "realtime closed during session.update".into(),
                ));
            }
            Err(e) => return Err(ProviderError::Transport(e)),
        }
    }

    // 3. On Bailian, pre-send one 100 ms silent PCM16 frame so image turns start instantly.
    if !is_openrouter {
        ws.send_json(&json!({
            "event_id": "evt_silence",
            "type": "input_audio_buffer.append",
            "audio": BASE64.encode(SILENT_PCM16_100MS),
        }))
        .await
        .map_err(ProviderError::Transport)?;
    }

    Ok(PooledSession {
        ws,
        created_at: Instant::now(),
        audio_unlocked: true,
    })
}

async fn dispatch_turn(
    session: &mut PooledSession,
    is_openrouter: bool,
    user_text: &str,
    images: &[String],
) -> Result<(), String> {
    let prompt = if user_text.is_empty() {
        "Continue."
    } else {
        user_text
    };
    if is_openrouter {
        let mut content = Vec::with_capacity(images.len() + 1);
        for img_b64 in images {
            content.push(json!({
                "type": "input_image",
                "image_url": format!("data:image/jpeg;base64,{img_b64}"),
            }));
        }
        content.push(json!({ "type": "input_text", "text": prompt }));
        session
            .ws
            .send_json(&json!({
                "type": "conversation.item.create",
                "item": {
                    "type": "message",
                    "role": "user",
                    "content": content,
                }
            }))
            .await?;
        session
            .ws
            .send_json(&json!({ "type": "response.create" }))
            .await?;
        return Ok(());
    }

    if !images.is_empty() {
        if !session.audio_unlocked {
            session
                .ws
                .send_json(&json!({
                    "event_id": "evt_silence",
                    "type": "input_audio_buffer.append",
                    "audio": BASE64.encode(SILENT_PCM16_100MS),
                }))
                .await?;
            session.audio_unlocked = true;
        }
        for (i, img_b64) in images.iter().enumerate() {
            session
                .ws
                .send_json(&json!({
                    "event_id": format!("evt_img_{i}"),
                    "type": "input_image_buffer.append",
                    "image": img_b64,
                }))
                .await?;
        }
    }

    session
        .ws
        .send_json(&json!({
            "event_id": "evt_item",
            "type": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": prompt}],
            }
        }))
        .await?;
    session
        .ws
        .send_json(&json!({
            "event_id": "evt_resp",
            "type": "response.create",
            "response": { "modalities": ["text"] },
        }))
        .await?;
    Ok(())
}

pub(crate) async fn stream(
    api_key: Option<&str>,
    messages: &[ChatMessage],
    _tools: &[ToolDefinition],
    config: &ModelConfig,
) -> Result<ModelStream, ProviderError> {
    let ws_url = resolve_ws_url(&config.base_url, &config.model_id)?;
    let (instructions, user_text, images) = extract_prompt(messages);
    let pool_key = PoolKey::new(&ws_url, api_key, &instructions);

    // Take a pre-warmed session if ready; otherwise connect fresh.
    let (mut session, from_pool) = match take_pooled(&pool_key).await {
        Some(s) => (s, true),
        None => (open_ready_session(&ws_url, api_key, &instructions).await?, false),
    };

    // Start warming the NEXT session immediately in the background.
    schedule_prewarm(
        ws_url.clone(),
        api_key.map(str::to_owned),
        instructions.clone(),
        pool_key,
    );

    let is_openrouter = ws_url.host_str().is_some_and(|h| h.contains("openrouter.ai"));
    if let Err(e) = dispatch_turn(&mut session, is_openrouter, &user_text, &images).await {
        if from_pool {
            // Stale pooled socket: transparently connect fresh and dispatch once.
            session = open_ready_session(&ws_url, api_key, &instructions).await?;
            dispatch_turn(&mut session, is_openrouter, &user_text, &images)
                .await
                .map_err(ProviderError::Transport)?;
        } else {
            return Err(ProviderError::Transport(e));
        }
    }

    let mut ws = session.ws;
    let (tx, rx) = mpsc::channel::<AgentResult<ModelChunk>>(64);
    tokio::spawn(async move {
        loop {
            match ws.recv_text().await {
                Ok(Some(raw)) => {
                    let v: Value = match serde_json::from_str(&raw) {
                        Ok(val) => val,
                        Err(_) => continue,
                    };
                    if let Some(msg) = extract_error_message(&v, raw.as_str()) {
                        let _ = tx
                            .send(Err(AgentError::Model(format!(
                                "qwen_realtime error: {msg}"
                            ))))
                            .await;
                        break;
                    }
                    match v.get("type").and_then(Value::as_str).unwrap_or("") {
                        "response.text.delta"
                        | "response.output_text.delta"
                        | "response.output_audio_transcript.delta" => {
                            if let Some(delta) = v.get("delta").and_then(Value::as_str) {
                                if !delta.is_empty()
                                    && tx
                                        .send(Ok(ModelChunk::TextDelta(delta.to_owned())))
                                        .await
                                        .is_err()
                                {
                                    break;
                                }
                            }
                        }
                        "response.done" => {
                            let usage = parse_usage(&v);
                            let _ = tx.send(Ok(ModelChunk::Done { usage })).await;
                            break;
                        }
                        _ => {}
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    let _ = tx.send(Err(AgentError::Model(e))).await;
                    break;
                }
            }
        }
    });

    Ok(Box::pin(ReceiverStream::new(rx)) as Pin<Box<_>>)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_ws_url_appends_model_and_converts_scheme() {
        let u = resolve_ws_url(
            "wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
            "qwen3.8-omni-flash-realtime",
        )
        .unwrap();
        assert_eq!(u.scheme(), "wss");
        assert_eq!(u.path(), "/api-ws/v1/realtime");
        assert!(u
            .query_pairs()
            .any(|(k, v)| k == "model" && v == "qwen3.8-omni-flash-realtime"));

        let u2 = resolve_ws_url(
            "https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "qwen3.8-omni-flash-realtime",
        )
        .unwrap();
        assert_eq!(u2.scheme(), "wss");
        assert_eq!(u2.path(), "/api-ws/v1/realtime");
    }

    #[test]
    fn extract_prompt_separates_system_text_and_images() {
        let msgs = vec![
            ChatMessage::system("sys prompt"),
            ChatMessage {
                role: Role::User,
                content: "find button".into(),
                parts: vec![ContentPart::Image {
                    mime_type: "image/png".into(),
                    source: ImageSource::InlineBase64 {
                        data: "AAAA".into(),
                    },
                }],
                tool_calls: None,
                tool_call_id: None,
                tool_batch_after_seq: None,
                reasoning_content: None,
                reasoning_signature: None,
                redacted_thinking: Vec::new(),
            },
        ];
        let (sys, text, imgs) = extract_prompt(&msgs);
        assert_eq!(sys, "sys prompt");
        assert_eq!(text, "find button");
        assert_eq!(imgs, vec!["AAAA".to_string()]);
    }

    #[test]
    fn extract_error_message_catches_bailian_code_without_type() {
        let raw = r#"{"code":"Arrearage","message":"Access denied, please make sure your account is in good standing.","request_id":"req-1"}"#;
        let v: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(
            extract_error_message(&v, raw).as_deref(),
            Some("Arrearage: Access denied, please make sure your account is in good standing.")
        );

        let typed_raw = r#"{"type":"error","error":{"code":"rate_limit","message":"too many requests"}}"#;
        let tv: Value = serde_json::from_str(typed_raw).unwrap();
        assert_eq!(
            extract_error_message(&tv, typed_raw).as_deref(),
            Some("rate_limit: too many requests")
        );

        let ok: Value = serde_json::from_str(r#"{"type":"session.updated"}"#).unwrap();
        assert_eq!(extract_error_message(&ok, "{}"), None);
    }
}
