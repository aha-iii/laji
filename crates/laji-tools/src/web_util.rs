//! HTTP 抓取与 HTML 简化为文本；含 SSRF 基础防护。

use std::collections::HashMap;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use laji_core::{AgentError, AgentResult, WebToolsSection};
use reqwest::Client;
use reqwest::Url;

const DEFAULT_MAX_BYTES: usize = 512 * 1024;

/// 复用带连接池的 `reqwest::Client`（按超时分桶缓存），避免每次 `web_search` / `web_fetch`
/// 重建 TLS 上下文与连接池。
pub fn http_client(timeout_ms: u64) -> Client {
    static CLIENTS: OnceLock<Mutex<HashMap<u64, Client>>> = OnceLock::new();
    let ms = timeout_ms.max(1_000);
    let cache = CLIENTS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(existing) = guard.get(&ms) {
            return existing.clone();
        }
    }
    let client = Client::builder()
        .timeout(Duration::from_millis(ms))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("Laji-Agent/2.2 (+https://github.com/nerve-agent)")
        .build()
        .unwrap_or_else(|_| Client::new());
    if let Ok(mut guard) = cache.lock() {
        if guard.len() < 16 {
            guard.insert(ms, client.clone());
        }
    }
    client
}

pub fn max_response_bytes(cfg: &WebToolsSection) -> usize {
    if cfg.max_response_bytes == 0 {
        DEFAULT_MAX_BYTES
    } else {
        cfg.max_response_bytes
    }
}

/// 仅允许 `http`/`https`；拒绝 localhost 与私有网段（DNS 解析后检查）。
pub fn validate_public_http_url(raw: &str) -> AgentResult<Url> {
    let url = Url::parse(raw.trim()).map_err(|e| AgentError::Tool(format!("invalid URL: {e}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(AgentError::Tool(format!(
                "unsupported URL scheme `{other}`; only http/https allowed"
            )));
        }
    }
    let host = url
        .host_str()
        .ok_or_else(|| AgentError::Tool("URL missing host".into()))?;
    if is_blocked_host(host) {
        return Err(AgentError::Tool(format!(
            "blocked host `{host}` (private/loopback URLs are not allowed)"
        )));
    }
    if let Ok(addrs) = (host, 0).to_socket_addrs() {
        for addr in addrs {
            if is_private_ip(addr.ip()) {
                return Err(AgentError::Tool(format!(
                    "blocked host `{host}` (resolves to private IP {})",
                    addr.ip()
                )));
            }
        }
    }
    Ok(url)
}

fn is_blocked_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h == "127.0.0.1"
        || h == "::1"
        || h == "0.0.0.0"
        || h.ends_with(".local")
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.octets()[0] == 169 && v4.octets()[1] == 254
        }
        IpAddr::V6(v6) => {
            let first = v6.segments()[0];
            let is_ula = (first & 0xfe00) == 0xfc00;
            let is_link_local = (first & 0xffc0) == 0xfe80;
            v6.is_loopback() || v6.is_unspecified() || is_ula || is_link_local
        }
    }
}

/// 抓回的正文。`truncated` 为真表示原始响应超过 `max_bytes`，只保留了前一段。
pub struct FetchedText {
    pub text: String,
    pub truncated: bool,
    /// 服务端声明的原始长度（没有 Content-Length 时为 None）。
    pub total_bytes: Option<usize>,
}

pub async fn fetch_text(client: &Client, url: &Url, max_bytes: usize) -> AgentResult<FetchedText> {
    let mut resp = client
        .get(url.clone())
        .send()
        .await
        .map_err(|e| AgentError::Tool(format!("HTTP request failed: {e}")))?;
    let status = resp.status();
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !status.is_success() {
        return Err(AgentError::Tool(format!("HTTP {status} for {url}")));
    }
    let total_bytes = resp.content_length().map(|n| n as usize);
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| AgentError::Tool(format!("read body failed: {e}")))?
    {
        if buf.len() + chunk.len() > max_bytes {
            let room = max_bytes.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    let raw = String::from_utf8_lossy(&buf);
    let html = ct.contains("html") || looks_like_html(&raw);
    let text = if html {
        let sealed = if truncated {
            seal_truncated_html(&raw)
        } else {
            raw.as_ref()
        };
        html_to_text(sealed)
    } else {
        raw.into_owned()
    };
    Ok(FetchedText {
        text,
        truncated,
        total_bytes,
    })
}

/// 截断可能把标签切成两半，或留下未闭合的 `<script>`/`<style>`（其内容会漏进正文）。
fn seal_truncated_html(s: &str) -> &str {
    let mut cut = s;
    if let Some(i) = cut.rfind('<') {
        if !cut[i..].contains('>') {
            cut = &cut[..i];
        }
    }
    let lower = cut.to_ascii_lowercase();
    for tag in ["script", "style"] {
        let open = format!("<{tag}");
        let close = format!("</{tag}>");
        if let Some(i) = lower.rfind(&open) {
            if !lower[i..].contains(&close) {
                cut = &cut[..i];
            }
        }
    }
    cut
}

fn looks_like_html(s: &str) -> bool {
    let t = s.trim_start();
    t.starts_with("<!DOCTYPE") || t.starts_with("<html") || t.starts_with("<HTML")
}

/// 去 script/style 与标签，保留可读段落。
pub fn html_to_text(html: &str) -> String {
    let mut s = html.to_string();
    for tag in ["script", "style", "noscript"] {
        let re = regex::Regex::new(&format!(r"(?is)<{tag}[^>]*>.*?</{tag}>")).unwrap();
        s = re.replace_all(&s, "\n").into_owned();
    }
    s = regex::Regex::new(r"(?i)<br\s*/?>")
        .unwrap()
        .replace_all(&s, "\n")
        .into_owned();
    s = regex::Regex::new(r"(?i)</p>")
        .unwrap()
        .replace_all(&s, "\n\n")
        .into_owned();
    s = regex::Regex::new(r"(?s)<[^>]+>")
        .unwrap()
        .replace_all(&s, " ")
        .into_owned();
    s = html_unescape_basic(&s);
    collapse_blank_lines(&s)
}

fn html_unescape_basic(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn collapse_blank_lines(s: &str) -> String {
    let mut out = String::new();
    let mut prev_blank = false;
    for line in s.lines() {
        let t = line.trim();
        if t.is_empty() {
            if !prev_blank {
                out.push('\n');
                prev_blank = true;
            }
        } else {
            out.push_str(t);
            out.push('\n');
            prev_blank = false;
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_localhost() {
        assert!(validate_public_http_url("http://localhost/x").is_err());
        assert!(validate_public_http_url("http://127.0.0.1/x").is_err());
    }

    #[test]
    fn sealing_truncated_html_drops_open_script() {
        let s = "<html><body><p>hi</p><script>var a = 1;";
        let sealed = seal_truncated_html(s);
        assert!(sealed.contains("hi"));
        assert!(!sealed.contains("var a"));
    }

    /// 起一个只答一次的本地 HTTP 服务，返回固定 HTML 正文。
    fn serve_once(body: String) -> Url {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut scratch = [0u8; 1024];
                let _ = sock.read(&mut scratch);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes());
                let _ = sock.flush();
            }
        });
        Url::parse(&format!("http://{addr}/big")).expect("url")
    }

    #[tokio::test]
    async fn stops_reading_at_the_limit_and_reports_truncation() {
        let filler = "padding padding padding. ".repeat(400);
        let body = format!(
            "<html><body><p>HEAD-MARKER</p>{filler}<p>TAIL-MARKER</p><script>var leak = 1;</script></body></html>"
        );
        let url = serve_once(body);
        let client = Client::new();
        let fetched = fetch_text(&client, &url, 4096).await.expect("fetch");
        assert!(fetched.truncated, "should be truncated");
        assert!(fetched.text.contains("HEAD-MARKER"));
        assert!(
            !fetched.text.contains("TAIL-MARKER"),
            "beyond limit must not reach context"
        );
        assert!(!fetched.text.contains("var leak"));
        assert_eq!(fetched.total_bytes.is_some(), true);
    }

    #[test]
    fn strips_html() {
        let html = "<html><body><h1>Hi</h1><p>World</p></body></html>";
        let text = html_to_text(html);
        assert!(text.contains("Hi"));
        assert!(text.contains("World"));
    }
}
