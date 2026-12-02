//! Local loopback redirect URI listener for OAuth authorization code callback.
//!
//! After capturing the code, responds with a branded HTML page that notifies the
//! running Laji Agent desktop app via loopback HTTP (`LAJI_OAUTH_NOTIFY_PORT`).

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use crate::client::McpError;

const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
/// Must match `@laji/bridge-client` `AGENT_SCHEME` (`laji-agent`).
const AGENT_SCHEME: &str = "laji-agent";

/// Start callback listener; returns `(redirect_uri, join_handle)`.
pub async fn spawn_oauth_callback(
    expected_state: String,
    server_name: String,
) -> Result<
    (
        String,
        tokio::task::JoinHandle<Result<(String, String), McpError>>,
    ),
    McpError,
> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| McpError::Transport(format!("oauth callback bind: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| McpError::Transport(format!("oauth callback addr: {e}")))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let handle = tokio::spawn(async move {
        let (mut stream, _) = tokio::time::timeout(CALLBACK_TIMEOUT, listener.accept())
            .await
            .map_err(|_| {
                McpError::Transport("oauth callback timed out waiting for browser redirect".into())
            })?
            .map_err(|e| McpError::Transport(format!("oauth callback accept: {e}")))?;
        let mut buf = vec![0u8; 8192];
        let n = tokio::time::timeout(CALLBACK_TIMEOUT, stream.read(&mut buf))
            .await
            .map_err(|_| McpError::Transport("oauth callback read timed out".into()))?
            .map_err(|e| McpError::Transport(format!("oauth callback read: {e}")))?;
        let req = String::from_utf8_lossy(&buf[..n]);
        let path = req
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .ok_or_else(|| McpError::Transport("oauth callback: malformed HTTP request".into()))?;
        let (code, state, err) = parse_callback_query(path)?;
        let success = err.is_none();
        let detail = err.as_deref();
        let html = oauth_result_html(success, &server_name, detail);
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        if let Some(e) = err {
            return Err(McpError::Transport(format!(
                "oauth authorization error: {e}"
            )));
        }
        if state != expected_state {
            return Err(McpError::Transport("oauth callback state mismatch".into()));
        }
        Ok((code, state))
    });
    Ok((redirect_uri, handle))
}

fn agent_oauth_deep_link(success: bool, server: &str, detail: Option<&str>) -> String {
    let mut url = Url::parse(&format!("{AGENT_SCHEME}://oauth/callback")).expect("static url");
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("status", if success { "success" } else { "error" });
        q.append_pair("server", server);
        if let Some(d) = detail.filter(|s| !s.is_empty()) {
            q.append_pair("detail", d);
        }
    }
    url.to_string()
}

fn oauth_notify_query(success: bool, server: &str, detail: Option<&str>) -> String {
    let status = if success { "success" } else { "error" };
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("status", status);
    ser.append_pair("server", server);
    if let Some(d) = detail.filter(|s| !s.is_empty()) {
        ser.append_pair("detail", d);
    }
    ser.finish()
}

fn oauth_notify_base() -> Option<String> {
    std::env::var("LAJI_OAUTH_NOTIFY_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .map(|port| format!("http://127.0.0.1:{port}/oauth/callback"))
}

/// Inline Laji Agent product mark (matches `apps/laji-agent/src/renderer/public/favicon.svg`).
const BRAND_MARK_SVG: &str = r##"<svg class="mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" aria-hidden="true"><defs><linearGradient id="laji-mark" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7dd3fc"/><stop offset="0.55" stop-color="#a78bfa"/><stop offset="1" stop-color="#ef7b78"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="#14121c"/><path d="M202 132V340H362" fill="none" stroke="url(#laji-mark)" stroke-width="62" stroke-linecap="round" stroke-linejoin="round"/><circle cx="202" cy="132" r="31" fill="#14121c"/><circle cx="202" cy="132" r="19" fill="#7dd3fc"/></svg>"##;

const PAGE_CSS: &str = r#"
:root {
  color-scheme: light dark;
  --page-top: #eef4ff;
  --page-bottom: #fbfcfe;
  --card: #ffffff;
  --card-soft: #fafbfc;
  --text-strong: #171717;
  --text-base: #6f6f6f;
  --text-weak: #9a9a9a;
  --border: #ebebeb;
  --primary: #1677ff;
  --primary-hover: #4096ff;
  --ok: #2dba26;
  --err: #ed4831;
  --shadow: 0 24px 60px -12px rgba(16,24,40,.14), 0 8px 20px -8px rgba(16,24,40,.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --page-top: #121820;
    --page-bottom: #0c0e11;
    --card: #161a1f;
    --card-soft: #131619;
    --text-strong: rgba(255,255,255,.94);
    --text-base: rgba(255,255,255,.62);
    --text-weak: rgba(255,255,255,.4);
    --border: #262b31;
    --primary: #2f7dff;
    --primary-hover: #4b91ff;
    --ok: #12c905;
    --err: #fc533a;
    --shadow: 0 24px 60px -12px rgba(0,0,0,.6);
  }
}
@media (prefers-reduced-motion: reduce) {
  .btn { transition: none; }
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; }
body {
  min-height: 100vh; display: grid; place-items: center; padding: 24px;
  background: radial-gradient(120% 120% at 50% 0%, var(--page-top), var(--page-bottom) 65%);
  color: var(--text-base);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  line-height: 1.5; -webkit-font-smoothing: antialiased;
}
.card {
  width: min(100%, 26rem);
  background: var(--card); border: 1px solid var(--border); border-radius: 16px;
  box-shadow: var(--shadow); overflow: hidden; text-align: center;
}
.card-body { padding: 2.5rem 2rem 1.75rem; }
.brand { position: relative; width: 52px; height: 52px; margin: 0 auto 1.125rem; }
.mark { display: block; width: 100%; height: 100%; }
.badge {
  position: absolute; right: -4px; bottom: -4px; width: 20px; height: 20px;
  display: none; align-items: center; justify-content: center;
  border-radius: 50%; border: 2px solid var(--card);
}
.badge svg { display: block; }
.card[data-status="success"] .badge-success { display: flex; background: var(--ok); }
.card[data-status="error"] .badge-error { display: flex; background: var(--err); }
.headline {
  margin: 0; font-size: 1.375rem; font-weight: 600; line-height: 1.3;
  letter-spacing: -0.01em; color: var(--text-strong);
}
.subtitle { margin: 0.5rem 0 0; font-size: 0.875rem; color: var(--text-base); }
.card-foot { padding: 1.25rem 2rem 1.5rem; border-top: 1px solid var(--border); background: var(--card-soft); }
.btn {
  width: 100%; height: 2.75rem; border: 0; border-radius: 10px;
  background: var(--primary); color: #fff;
  font: inherit; font-size: 0.9375rem; font-weight: 600;
  cursor: pointer; transition: background 0.15s ease, transform 0.1s ease;
}
.btn:hover { background: var(--primary-hover); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible { outline: 2px solid var(--primary-hover); outline-offset: 2px; }
.hint { margin: 0.75rem 0 0; font-size: 0.75rem; color: var(--text-weak); }
"#;

/// Callback page: notify Laji Agent on loopback; auto-close tab when possible.
/// Layout: brand mark with status badge, headline, subtitle, primary return button.
fn oauth_result_html(success: bool, server: &str, detail: Option<&str>) -> String {
    let title = if success {
        "授权成功"
    } else {
        "授权失败"
    };
    let status = if success { "success" } else { "error" };
    let headline = if success {
        "授权成功"
    } else {
        "授权失败"
    };
    let subtitle = if success {
        "已完成，可关闭此页面"
    } else {
        "授权未完成，请回到 Laji Agent 中重试"
    };
    let notify_base = oauth_notify_base();
    let notify_script = notify_base
        .as_deref()
        .map(|base| {
            let query = oauth_notify_query(success, server, detail);
            format!(
                r#"window.__lajiOauthNotify = function () {{ return fetch({notify_url}).catch(function () {{}}); }};"#,
                notify_url = serde_json::to_string(&format!("{base}?{query}"))
                    .unwrap_or_else(|_| "\"\"".into())
            )
        })
        .unwrap_or_else(|| "window.__lajiOauthNotify = function () {};".to_string());
    let auto_close_ms = if notify_base.is_some() { 2500 } else { 4000 };
    format!(
        r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>{title} · Laji Agent</title>
<style>
{css}
</style>
<script>
  (function () {{
    {notify_script}
    function fire() {{ try {{ window.__lajiOauthNotify(); }} catch (e) {{}} }}
    function closeSoon(ms) {{ setTimeout(function () {{ try {{ window.close(); }} catch (e) {{}} }}, ms); }}
    function run() {{ fire(); closeSoon({auto_close_ms}); }}
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run);
    else run();
    var btn = document.getElementById("return-btn");
    if (btn) btn.addEventListener("click", function () {{ fire(); closeSoon(200); }});
  }})();
</script>
</head>
<body>
  <div class="card" data-status="{status}">
    <div class="card-body">
      <div class="brand">{brand_mark}<span class="badge badge-success" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2.4 6.2 4.9 8.7 9.6 3.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="badge badge-error" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 2 8 8M8 2 2 8" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg></span></div>
      <h1 class="headline">{headline}</h1>
      <p class="subtitle">{subtitle}</p>
    </div>
    <div class="card-foot">
      <button id="return-btn" class="btn" type="button">返回 Laji</button>
      <p class="hint">浏览器不允许自动关闭，请手动关闭</p>
    </div>
  </div>
</body>
</html>"##,
        css = PAGE_CSS,
        brand_mark = BRAND_MARK_SVG,
        auto_close_ms = auto_close_ms,
        title = title,
        status = status,
        headline = headline,
        subtitle = subtitle,
        notify_script = notify_script,
    )
}

fn parse_callback_query(
    path_and_query: &str,
) -> Result<(String, String, Option<String>), McpError> {
    let url = Url::parse(&format!("http://localhost{path_and_query}"))
        .map_err(|e| McpError::Transport(format!("oauth callback url: {e}")))?;
    let mut code = String::new();
    let mut state = String::new();
    let mut err = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = v.into_owned(),
            "state" => state = v.into_owned(),
            "error" => err = Some(v.into_owned()),
            _ => {}
        }
    }
    if code.is_empty() && err.is_none() {
        return Err(McpError::Transport(
            "oauth callback missing authorization code".into(),
        ));
    }
    Ok((code, state, err))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oauth_html_includes_branding_and_headline() {
        let html = oauth_result_html(true, "my-mcp", None);
        assert!(html.contains("授权成功"));
        assert!(html.contains("已完成，可关闭此页面"));
        assert!(html.contains("返回 Laji"));
        assert!(html.contains("浏览器不允许自动关闭，请手动关闭"));
        assert!(html.contains("Laji Agent"));
        assert!(html.contains("class=\"brand\""));
        assert!(html.contains("class=\"badge badge-success\""));
        assert!(!html.contains("laji-agent://"));
        assert!(!html.contains("my-mcp"));
        assert!(!html.contains(">N<"));
    }

    #[test]
    fn agent_oauth_deep_link_encodes_server() {
        let u = agent_oauth_deep_link(true, "a b", None);
        assert!(u.starts_with("laji-agent://oauth/callback?"));
        assert!(u.contains("server=a+b") || u.contains("server=a%20b"));
    }
}
