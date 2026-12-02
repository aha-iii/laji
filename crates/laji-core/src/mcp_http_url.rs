//! MCP HTTP(S) URL 校验链：与浏览器 / Node `fetch` 的 restricted ports 对齐，
//! 防止 Streamable HTTP 传输连到 IRC、SMTP 等非 HTTP 协议默认端口（跨协议攻击面）。
//!
//! 与 [`laji_tools::web_util::validate_public_http_url`] 不同：MCP 允许 `127.0.0.1` 等 loopback。

use url::Url;

use crate::error::{AgentError, AgentResult};

/// 单步校验；链式调用见 [`validate_mcp_http_url`]。
pub trait McpHttpUrlCheck {
    fn check(&self, url: &Url) -> AgentResult<()>;
}

struct SchemeCheck;

impl McpHttpUrlCheck for SchemeCheck {
    fn check(&self, url: &Url) -> AgentResult<()> {
        match url.scheme() {
            "http" | "https" => Ok(()),
            other => Err(AgentError::Other(format!(
                "MCP HTTP url scheme must be http or https, got {other:?}"
            ))),
        }
    }
}

struct RestrictedPortCheck;

impl McpHttpUrlCheck for RestrictedPortCheck {
    fn check(&self, url: &Url) -> AgentResult<()> {
        let port = effective_port(url);
        if is_restricted_port(port) {
            return Err(AgentError::Other(format!(
                "MCP HTTP url uses restricted port {port} (blocked like browser fetch bad ports)"
            )));
        }
        Ok(())
    }
}

/// 校验链顺序：scheme → restricted port。后续可在此追加 credential-in-url 等步骤。
const CHECK_CHAIN: &[&dyn McpHttpUrlCheck] = &[&SchemeCheck, &RestrictedPortCheck];

/// 解析并执行 MCP HTTP URL 校验链。
pub fn validate_mcp_http_url(raw: &str) -> AgentResult<()> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(AgentError::Other(
            "MCP HTTP url must not be empty".to_string(),
        ));
    }
    let url = Url::parse(raw)
        .map_err(|e| AgentError::Other(format!("MCP HTTP url is not a valid URL: {e}")))?;
    for check in CHECK_CHAIN {
        check.check(&url)?;
    }
    Ok(())
}

/// 与 Chromium `port_util` / Node undici `badPorts` 对齐的受限端口表。
fn is_restricted_port(port: u16) -> bool {
    RESTRICTED_PORTS.binary_search(&port).is_ok()
}

fn effective_port(url: &Url) -> u16 {
    if let Some(port) = url.port() {
        return port;
    }
    match url.scheme() {
        "https" => 443,
        _ => 80,
    }
}

/// Sorted for `binary_search`. Keep in sync with `@laji/client-core/shared/mcp-http-url.ts`.
const RESTRICTED_PORTS: &[u16] = &[
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
    103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 179, 389, 427, 465, 512,
    513, 514, 515, 526, 530, 531, 532, 540, 548, 556, 563, 587, 601, 636, 993, 995, 2049, 3659,
    4045, 4190, 6000, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_common_http_ports_and_loopback() {
        for u in [
            "http://127.0.0.1:8080/mcp",
            "http://localhost:8888/mcp",
            "https://mcp.example.com/mcp",
            "https://host:9443/t/tenant/mcp/entity-reads",
        ] {
            validate_mcp_http_url(u).unwrap_or_else(|e| panic!("{u}: {e}"));
        }
    }

    #[test]
    fn blocks_irc_and_smtp_ports() {
        for u in [
            "http://127.0.0.1:6667/mcp",
            "http://example.com:25/mcp",
            "https://host:6666/mcp",
        ] {
            let err = validate_mcp_http_url(u).unwrap_err().to_string();
            assert!(err.contains("restricted port"), "{u}: {err}");
        }
    }

    #[test]
    fn rejects_non_http_scheme() {
        let err = validate_mcp_http_url("ftp://127.0.0.1/mcp")
            .unwrap_err()
            .to_string();
        assert!(err.contains("scheme"));
    }
}
