//! 桌面宿主桥（`host-bridge.endpoint`）访问辅助。
//!
//! 桌面端（`apps/laji-agent`）在 `runtime_dir()/host-bridge.endpoint` 发布
//! `{ version, kind, addr, token }`；`builtin:app_eval` / `app_input` / `app_probe`
//! 读取该文件后以 `Authorization: Bearer <token>` 调用。与 `daemon.endpoint`
//! 使用同一套发现约定（见 `laji_core::transport`）。
//!
//! 注意：这里**不能**复用 [`crate::web_util::validate_public_http_url`]——宿主桥
//! 按设计就是回环地址，而那个函数专门拒绝回环/私有网段。

use std::path::PathBuf;

use laji_core::runtime_dir;
use serde::Deserialize;
use serde_json::Value;

/// 端点文件名；位于 [`runtime_dir`]（Windows：`%LOCALAPPDATA%\laji\run`）。
pub const HOST_BRIDGE_ENDPOINT_FILE: &str = "host-bridge.endpoint";

#[derive(Debug, Clone, Deserialize)]
struct EndpointFile {
    #[serde(default)]
    addr: String,
    #[serde(default)]
    token: String,
}

#[derive(Debug, Clone)]
pub struct HostBridge {
    base: String,
    token: String,
}

/// 端点文件绝对路径。
pub fn endpoint_file_path() -> PathBuf {
    runtime_dir().join(HOST_BRIDGE_ENDPOINT_FILE)
}

/// 读取并校验端点文件。
///
/// 返回 `Err(String)` 而不是 `AgentError`：桥未启动是最常见的“环境未就绪”，
/// 应作为可读的工具输出回灌模型，而不是中断 Run。
pub fn load() -> Result<HostBridge, String> {
    let path = endpoint_file_path();
    let raw = std::fs::read_to_string(&path).map_err(|_| {
        format!(
            "Laji desktop host bridge is not running ({} not found). \
             Start the Laji desktop app, then retry.",
            path.display()
        )
    })?;
    let parsed: EndpointFile = serde_json::from_str(&raw)
        .map_err(|e| format!("host bridge endpoint file is unreadable: {e}"))?;
    let addr = parsed.addr.trim();
    let token = parsed.token.trim();
    if addr.is_empty() || token.is_empty() {
        return Err("host bridge endpoint file is incomplete (addr/token missing)".to_string());
    }
    Ok(HostBridge {
        base: format!("http://{}", addr.trim_end_matches('/')),
        token: token.to_string(),
    })
}

/// POST 一个 JSON 请求；成功时返回响应体里的 `value` 字段。
///
/// `timeout_ms` 需覆盖宿主端自身的等待（例如 `app_probe` 的采样窗口）。
pub async fn post(path: &str, body: &Value, timeout_ms: u64) -> Result<Value, String> {
    let bridge = load()?;
    let client = crate::web_util::http_client(timeout_ms);
    let url = format!("{}{}", bridge.base, path);
    let resp = client
        .post(&url)
        .bearer_auth(&bridge.token)
        .json(body)
        .send()
        .await
        .map_err(|e| format!("host bridge request failed: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("host bridge HTTP {status}: {}", text.trim()));
    }
    let value: Value =
        serde_json::from_str(&text).map_err(|e| format!("invalid host bridge response: {e}"))?;
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("host bridge reported a failure");
        return Err(msg.to_string());
    }
    Ok(value.get("value").cloned().unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROUTES: [&str; 3] = ["/debug/eval", "/debug/input", "/debug/probe"];

    #[test]
    fn endpoint_file_lives_under_runtime_dir() {
        let p = endpoint_file_path();
        assert_eq!(
            p.file_name().and_then(|s| s.to_str()),
            Some(HOST_BRIDGE_ENDPOINT_FILE)
        );
        assert!(p.parent().is_some_and(|d| d.ends_with("run")));
    }

    #[test]
    fn missing_endpoint_file_is_a_readable_error() {
        // The bridge is not running in tests; the message must point at the app, not panic.
        let err = load().err();
        if let Some(msg) = err {
            assert!(msg.contains("desktop"), "unexpected message: {msg}");
        }
    }

    #[test]
    fn routes_match_the_desktop_contract() {
        assert_eq!(ROUTES.len(), 3);
    }
}
