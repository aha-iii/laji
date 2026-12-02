//! MCP OAuth 2.1 authorization code + PKCE flow (RFC 8707 resource indicator).

use std::time::Duration;

use laji_core::McpAuthConfig;
use serde::Deserialize;
use tracing::{info, warn};
use url::Url;

use super::callback::spawn_oauth_callback;
use super::discovery::{
    canonical_resource_uri, challenge_from_response, fetch_authorization_server_metadata,
    fetch_protected_resource_metadata, AuthorizationServerMetadata, WwwAuthenticateChallenge,
};
use super::pkce::generate_pkce_s256;
use super::store::{delete_tokens, load_tokens, save_tokens, StoredTokens};
use crate::client::McpError;

const TOKEN_SKEW: Duration = Duration::from_secs(60);
const CLIENT_NAME: &str = "Laji Agent MCP Client";

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DynamicRegistrationResponse {
    client_id: String,
}

/// Obtain a valid access token for an HTTP MCP server (load, refresh, or full browser flow).
pub async fn ensure_access_token(
    http: &reqwest::Client,
    server_name: &str,
    mcp_url: &str,
    auth_cfg: Option<&McpAuthConfig>,
    challenge: WwwAuthenticateChallenge,
) -> Result<String, McpError> {
    if let Some(stored) = load_tokens(server_name)? {
        if stored.is_access_valid(TOKEN_SKEW) {
            return Ok(stored.access_token.clone());
        }
        if let Some(ref refresh) = stored.refresh_token {
            match refresh_access_token(http, &stored, refresh).await {
                Ok(tokens) => {
                    save_tokens(server_name, &tokens)?;
                    return Ok(tokens.access_token);
                }
                Err(e) => {
                    warn!(server = %server_name, error = %e, "oauth refresh failed; starting new authorization");
                    delete_tokens(server_name);
                }
            }
        }
    }
    let tokens = run_authorization_flow(http, server_name, mcp_url, auth_cfg, challenge).await?;
    save_tokens(server_name, &tokens)?;
    Ok(tokens.access_token)
}

/// Run full OAuth authorization (browser + PKCE).
async fn run_authorization_flow(
    http: &reqwest::Client,
    server_name: &str,
    mcp_url: &str,
    auth_cfg: Option<&McpAuthConfig>,
    challenge: WwwAuthenticateChallenge,
) -> Result<StoredTokens, McpError> {
    let resource = canonical_resource_uri(mcp_url)?;
    let prm = fetch_protected_resource_metadata(http, mcp_url, &challenge).await?;
    let issuer = pick_authorization_server(auth_cfg, &prm)?;
    let as_meta = fetch_authorization_server_metadata(http, &issuer).await?;
    verify_pkce_support(&as_meta)?;
    let scope = pick_scope(auth_cfg, &challenge, &prm, &as_meta);
    let (redirect_uri, callback_handle) = {
        let state = uuid::Uuid::new_v4().to_string();
        let (uri, handle) = spawn_oauth_callback(state.clone(), server_name.to_string()).await?;
        (uri, (handle, state))
    };
    let client_id = resolve_client_id(http, auth_cfg, &as_meta, &redirect_uri).await?;
    let (verifier, challenge_str) = generate_pkce_s256();
    let auth_url = build_authorize_url(
        &as_meta,
        &client_id,
        &redirect_uri,
        &challenge_str,
        &resource,
        scope.as_deref(),
        &callback_handle.1,
    )?;
    info!(server = %server_name, %resource, "opening browser for MCP OAuth authorization");
    webbrowser::open(&auth_url).map_err(|e| {
        McpError::Transport(format!(
            "failed to open browser for OAuth (open {auth_url} manually): {e}"
        ))
    })?;
    let (code, _) = callback_handle
        .0
        .await
        .map_err(|e| McpError::Transport(format!("oauth callback task failed: {e}")))??;
    exchange_code_for_tokens(
        http,
        &as_meta,
        &client_id,
        &code,
        &redirect_uri,
        &verifier,
        &resource,
    )
    .await
    .map(|mut t| {
        t.token_endpoint = Some(as_meta.token_endpoint.clone());
        t.client_id = Some(client_id);
        t
    })
}

fn pick_authorization_server(
    auth_cfg: Option<&McpAuthConfig>,
    prm: &super::discovery::ProtectedResourceMetadata,
) -> Result<String, McpError> {
    if let Some(cfg) = auth_cfg {
        if !cfg.token_url.trim().is_empty() {
            // Pre-configured issuer override: derive issuer from token_url path when possible.
            if let Ok(u) = Url::parse(cfg.token_url.trim()) {
                let mut issuer = u.clone();
                issuer.set_path("");
                issuer.set_query(None);
                return Ok(issuer.to_string().trim_end_matches('/').to_string());
            }
        }
    }
    prm.authorization_servers.first().cloned().ok_or_else(|| {
        McpError::Transport("protected resource metadata has no authorization_servers".into())
    })
}

fn pick_scope(
    auth_cfg: Option<&McpAuthConfig>,
    challenge: &WwwAuthenticateChallenge,
    prm: &super::discovery::ProtectedResourceMetadata,
    as_meta: &AuthorizationServerMetadata,
) -> Option<String> {
    if let Some(cfg) = auth_cfg {
        if !cfg.scopes.is_empty() {
            return Some(cfg.scopes.join(" "));
        }
    }
    if let Some(s) = &challenge.scope {
        if !s.is_empty() {
            return Some(s.clone());
        }
    }
    let scopes = if !prm.scopes_supported.is_empty() {
        prm.scopes_supported.clone()
    } else {
        as_meta.scopes_supported.clone()
    };
    if scopes.is_empty() {
        None
    } else {
        Some(scopes.join(" "))
    }
}

fn verify_pkce_support(as_meta: &AuthorizationServerMetadata) -> Result<(), McpError> {
    if as_meta.code_challenge_methods_supported.is_empty() {
        // OIDC providers often omit the field; proceed with S256.
        return Ok(());
    }
    if as_meta
        .code_challenge_methods_supported
        .iter()
        .any(|m| m.eq_ignore_ascii_case("S256"))
    {
        Ok(())
    } else {
        Err(McpError::Transport(
            "authorization server does not advertise PKCE S256".into(),
        ))
    }
}

async fn resolve_client_id(
    http: &reqwest::Client,
    auth_cfg: Option<&McpAuthConfig>,
    as_meta: &AuthorizationServerMetadata,
    redirect_uri: &str,
) -> Result<String, McpError> {
    if let Some(cfg) = auth_cfg {
        if !cfg.client_id.trim().is_empty() {
            return Ok(cfg.client_id.trim().to_string());
        }
    }
    let Some(reg_url) = as_meta.registration_endpoint.as_deref() else {
        return Err(McpError::Transport(
            "no client_id configured and authorization server has no registration_endpoint; set auth.client_id in config".into(),
        ));
    };
    let body = serde_json::json!({
        "client_name": CLIENT_NAME,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "native"
    });
    let resp = http
        .post(reg_url)
        .json(&body)
        .send()
        .await
        .map_err(|e| McpError::Transport(format!("dynamic client registration: {e}")))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(McpError::Transport(format!(
            "dynamic client registration -> http {}: {}",
            status.as_u16(),
            text.chars().take(400).collect::<String>()
        )));
    }
    let reg: DynamicRegistrationResponse = resp
        .json()
        .await
        .map_err(|e| McpError::Transport(format!("parse registration response: {e}")))?;
    Ok(reg.client_id)
}

fn build_authorize_url(
    as_meta: &AuthorizationServerMetadata,
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    resource: &str,
    scope: Option<&str>,
    state: &str,
) -> Result<String, McpError> {
    let mut url = Url::parse(&as_meta.authorization_endpoint)
        .map_err(|e| McpError::Transport(format!("authorization_endpoint: {e}")))?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("response_type", "code");
        q.append_pair("client_id", client_id);
        q.append_pair("redirect_uri", redirect_uri);
        q.append_pair("code_challenge", code_challenge);
        q.append_pair("code_challenge_method", "S256");
        q.append_pair("state", state);
        q.append_pair("resource", resource);
        if let Some(s) = scope {
            q.append_pair("scope", s);
        }
    }
    Ok(url.to_string())
}

async fn exchange_code_for_tokens(
    http: &reqwest::Client,
    as_meta: &AuthorizationServerMetadata,
    client_id: &str,
    code: &str,
    redirect_uri: &str,
    verifier: &str,
    resource: &str,
) -> Result<StoredTokens, McpError> {
    let params = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", client_id),
        ("code_verifier", verifier),
        ("resource", resource),
    ];
    let resp = http
        .post(&as_meta.token_endpoint)
        .form(&params)
        .send()
        .await
        .map_err(|e| McpError::Transport(format!("token exchange: {e}")))?;
    token_response_to_stored(resp, Some(resource)).await
}

async fn refresh_access_token(
    http: &reqwest::Client,
    stored: &StoredTokens,
    refresh_token: &str,
) -> Result<StoredTokens, McpError> {
    let token_endpoint = stored.token_endpoint.as_deref().ok_or_else(|| {
        McpError::Transport("stored tokens missing token_endpoint; re-authorize".into())
    })?;
    let resource = stored.resource.as_deref().ok_or_else(|| {
        McpError::Transport("stored tokens missing resource; re-authorize".into())
    })?;
    let mut params = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token.to_string()),
        ("resource", resource.to_string()),
    ];
    if let Some(cid) = &stored.client_id {
        params.push(("client_id", cid.clone()));
    }
    let form: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let resp = http
        .post(token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|e| McpError::Transport(format!("token refresh: {e}")))?;
    token_response_to_stored(resp, Some(resource))
        .await
        .map(|mut t| {
            t.token_endpoint = stored.token_endpoint.clone();
            t.client_id = stored.client_id.clone();
            t
        })
}

async fn token_response_to_stored(
    resp: reqwest::Response,
    resource: Option<&str>,
) -> Result<StoredTokens, McpError> {
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(McpError::Transport(format!(
            "token endpoint -> http {}: {}",
            status.as_u16(),
            text.chars().take(400).collect::<String>()
        )));
    }
    let tr: TokenResponse = resp
        .json()
        .await
        .map_err(|e| McpError::Transport(format!("parse token response: {e}")))?;
    let expires_at = tr
        .expires_in
        .map(|secs| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64 + secs as i64)
                .unwrap_or(0)
        })
        .unwrap_or(0);
    Ok(StoredTokens {
        access_token: tr.access_token,
        refresh_token: tr.refresh_token,
        token_type: tr.token_type.unwrap_or_else(|| "Bearer".into()),
        scope: tr.scope,
        expires_at,
        resource: resource.map(str::to_string),
        token_endpoint: None,
        client_id: None,
    })
}

/// Build challenge from a 401 response body context.
pub fn challenge_from_401(resp: &reqwest::Response) -> WwwAuthenticateChallenge {
    challenge_from_response(resp)
}

/// Whether HTTP MCP should attempt OAuth on 401.
pub fn oauth_enabled_for_config(auth: Option<&McpAuthConfig>) -> bool {
    match auth {
        None => true,
        Some(a) => a.kind.is_empty() || a.kind.eq_ignore_ascii_case("oauth"),
    }
}

/// Whether bearer env auth is configured (disables auto OAuth).
pub fn bearer_configured(auth: Option<&McpAuthConfig>) -> bool {
    auth.is_some_and(|a| a.kind.eq_ignore_ascii_case("bearer"))
}
