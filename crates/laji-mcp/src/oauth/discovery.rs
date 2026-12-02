//! OAuth Protected Resource Metadata (RFC 9728) and Authorization Server Metadata (RFC 8414) discovery.

use reqwest::header::WWW_AUTHENTICATE;
use reqwest::StatusCode;
use serde::Deserialize;
use url::Url;

use crate::client::McpError;

/// Parsed `WWW-Authenticate: Bearer …` challenge from a 401 response.
#[derive(Debug, Clone, Default)]
pub struct WwwAuthenticateChallenge {
    pub resource_metadata: Option<String>,
    pub scope: Option<String>,
    pub error: Option<String>,
}

/// RFC 9728 Protected Resource Metadata (subset used by MCP).
#[derive(Debug, Clone, Deserialize)]
pub struct ProtectedResourceMetadata {
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub authorization_servers: Vec<String>,
    #[serde(default)]
    pub scopes_supported: Vec<String>,
}

/// RFC 8414 Authorization Server Metadata (subset used by MCP).
#[derive(Debug, Clone, Deserialize)]
pub struct AuthorizationServerMetadata {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    #[serde(default)]
    pub code_challenge_methods_supported: Vec<String>,
    #[serde(default)]
    pub scopes_supported: Vec<String>,
}

/// Parse `WWW-Authenticate` Bearer challenge parameters.
pub fn parse_www_authenticate(header: &str) -> WwwAuthenticateChallenge {
    let mut out = WwwAuthenticateChallenge::default();
    let lower = header.to_ascii_lowercase();
    if !lower.starts_with("bearer") {
        return out;
    }
    let rest = header[6..].trim_start_matches(|c| c == ' ' || c == '\t');
    for part in split_auth_params(rest) {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = trim_auth_value(value.trim());
        match key.as_str() {
            "resource_metadata" => out.resource_metadata = Some(value),
            "scope" => out.scope = Some(value),
            "error" => out.error = Some(value),
            _ => {}
        }
    }
    out
}

fn split_auth_params(s: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut in_quote = false;
    for (i, ch) in s.char_indices() {
        match ch {
            '"' => in_quote = !in_quote,
            ',' if !in_quote => {
                parts.push(s[start..i].trim());
                start = i + 1;
            }
            _ => {}
        }
    }
    if start < s.len() {
        parts.push(s[start..].trim());
    }
    parts
}

fn trim_auth_value(v: &str) -> String {
    if v.starts_with('"') && v.ends_with('"') && v.len() >= 2 {
        v[1..v.len() - 1].replace("\\\"", "\"")
    } else {
        v.to_string()
    }
}

/// Fetch PRM from URL in `WWW-Authenticate`, or probe well-known URIs (RFC 9728).
pub async fn fetch_protected_resource_metadata(
    http: &reqwest::Client,
    mcp_url: &str,
    challenge: &WwwAuthenticateChallenge,
) -> Result<ProtectedResourceMetadata, McpError> {
    if let Some(url) = &challenge.resource_metadata {
        return fetch_prm(http, url).await;
    }
    let base = Url::parse(mcp_url).map_err(|e| McpError::Transport(format!("mcp url: {e}")))?;
    let candidates = well_known_prm_urls(&base);
    for url in candidates {
        if let Ok(meta) = fetch_prm(http, &url).await {
            return Ok(meta);
        }
    }
    Err(McpError::Transport(
        "could not discover OAuth protected resource metadata (401 without resource_metadata and well-known probe failed)".into(),
    ))
}

async fn fetch_prm(
    http: &reqwest::Client,
    url: &str,
) -> Result<ProtectedResourceMetadata, McpError> {
    let resp = http
        .get(url)
        .send()
        .await
        .map_err(|e| McpError::Transport(format!("GET {url}: {e}")))?;
    if !resp.status().is_success() {
        return Err(McpError::Transport(format!(
            "GET {url} -> http {}",
            resp.status().as_u16()
        )));
    }
    resp.json()
        .await
        .map_err(|e| McpError::Transport(format!("parse PRM from {url}: {e}")))
}

/// Build well-known PRM URLs per RFC 9728 (path insertion then root).
fn well_known_prm_urls(mcp: &Url) -> Vec<String> {
    let mut out = Vec::new();
    let scheme = mcp.scheme();
    let host = mcp.host_str().unwrap_or("");
    let port = mcp.port();
    let authority = match port {
        Some(p) if !default_port(scheme, p) => format!("{host}:{p}"),
        _ => host.to_string(),
    };
    let path = mcp.path().trim_end_matches('/');
    if !path.is_empty() && path != "/" {
        out.push(format!(
            "{scheme}://{authority}/.well-known/oauth-protected-resource{path}"
        ));
    }
    out.push(format!(
        "{scheme}://{authority}/.well-known/oauth-protected-resource"
    ));
    out
}

fn default_port(scheme: &str, port: u16) -> bool {
    matches!((scheme, port), ("http", 80) | ("https", 443))
}

/// Discover authorization server metadata (RFC 8414 + OIDC fallback).
pub async fn fetch_authorization_server_metadata(
    http: &reqwest::Client,
    issuer: &str,
) -> Result<AuthorizationServerMetadata, McpError> {
    let issuer_url =
        Url::parse(issuer).map_err(|e| McpError::Transport(format!("issuer url: {e}")))?;
    for url in as_metadata_urls(&issuer_url) {
        if let Ok(meta) = fetch_as_metadata(http, &url).await {
            if !meta.code_challenge_methods_supported.is_empty()
                && !meta
                    .code_challenge_methods_supported
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case("S256"))
            {
                return Err(McpError::Transport(format!(
                    "authorization server {issuer} does not support PKCE S256"
                )));
            }
            return Ok(meta);
        }
    }
    Err(McpError::Transport(format!(
        "could not discover authorization server metadata for {issuer}"
    )))
}

fn as_metadata_urls(issuer: &Url) -> Vec<String> {
    let scheme = issuer.scheme();
    let host = issuer.host_str().unwrap_or("");
    let port = issuer.port();
    let authority = match port {
        Some(p) if !default_port(scheme, p) => format!("{host}:{p}"),
        _ => host.to_string(),
    };
    let path = issuer.path().trim_matches('/');
    let mut out = Vec::new();
    if path.is_empty() {
        out.push(format!(
            "{scheme}://{authority}/.well-known/oauth-authorization-server"
        ));
        out.push(format!(
            "{scheme}://{authority}/.well-known/openid-configuration"
        ));
    } else {
        out.push(format!(
            "{scheme}://{authority}/.well-known/oauth-authorization-server/{path}"
        ));
        out.push(format!(
            "{scheme}://{authority}/.well-known/openid-configuration/{path}"
        ));
        out.push(format!(
            "{scheme}://{authority}/{path}/.well-known/openid-configuration"
        ));
    }
    out
}

async fn fetch_as_metadata(
    http: &reqwest::Client,
    url: &str,
) -> Result<AuthorizationServerMetadata, McpError> {
    let resp = http
        .get(url)
        .send()
        .await
        .map_err(|e| McpError::Transport(format!("GET {url}: {e}")))?;
    if !resp.status().is_success() {
        return Err(McpError::Transport(format!(
            "GET {url} -> http {}",
            resp.status().as_u16()
        )));
    }
    let meta: AuthorizationServerMetadata = resp
        .json()
        .await
        .map_err(|e| McpError::Transport(format!("parse AS metadata from {url}: {e}")))?;
    if meta.authorization_endpoint.is_empty() || meta.token_endpoint.is_empty() {
        return Err(McpError::Transport(format!(
            "AS metadata at {url} missing authorization_endpoint or token_endpoint"
        )));
    }
    Ok(meta)
}

/// Canonical MCP resource URI for RFC 8707 `resource` parameter.
pub fn canonical_resource_uri(mcp_url: &str) -> Result<String, McpError> {
    let mut url = Url::parse(mcp_url).map_err(|e| McpError::Transport(format!("mcp url: {e}")))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(McpError::Transport("resource URI must be http(s)".into()));
    }
    url.set_fragment(None);
    let mut s = url.to_string();
    if s.ends_with('/') && url.path() != "/" {
        s.pop();
    }
    Ok(s)
}

/// Extract `WWW-Authenticate` from a 401 response.
pub fn challenge_from_response(resp: &reqwest::Response) -> WwwAuthenticateChallenge {
    resp.headers()
        .get(WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .map(parse_www_authenticate)
        .unwrap_or_default()
}

pub fn is_unauthorized(status: StatusCode) -> bool {
    status == StatusCode::UNAUTHORIZED
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_www_authenticate_bearer_challenge() {
        let h = r#"Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read""#;
        let c = parse_www_authenticate(h);
        assert_eq!(
            c.resource_metadata.as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource")
        );
        assert_eq!(c.scope.as_deref(), Some("files:read"));
    }

    #[test]
    fn well_known_prm_urls_for_path_endpoint() {
        let u = Url::parse("https://test-mars.rektec.cn/mcp/apitest").unwrap();
        let urls = well_known_prm_urls(&u);
        assert!(urls[0].contains("/.well-known/oauth-protected-resource/mcp/apitest"));
        assert!(urls[1].ends_with("/.well-known/oauth-protected-resource"));
    }
}
