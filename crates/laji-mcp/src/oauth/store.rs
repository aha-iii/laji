//! OAuth token persistence under `{data_dir}/mcp-oauth/` (0600 files, not in config).

use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use laji_core::data_dir;
use serde::{Deserialize, Serialize};

use crate::client::McpError;

const SERVICE_DIR: &str = "mcp-oauth";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredTokens {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_type: String,
    #[serde(default)]
    pub scope: Option<String>,
    /// Unix seconds when access_token expires; 0 = unknown / no expiry.
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub token_endpoint: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
}

impl StoredTokens {
    pub fn is_access_valid(&self, skew: Duration) -> bool {
        if self.access_token.is_empty() {
            return false;
        }
        if self.expires_at <= 0 {
            return true;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        now + (skew.as_secs() as i64) < self.expires_at
    }
}

pub fn token_path(server_name: &str) -> PathBuf {
    data_dir()
        .join(SERVICE_DIR)
        .join(format!("{server_name}.json"))
}

pub fn load_tokens(server_name: &str) -> Result<Option<StoredTokens>, McpError> {
    let path = token_path(server_name);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| McpError::Transport(format!("read oauth tokens {}: {e}", path.display())))?;
    let tokens: StoredTokens = serde_json::from_str(&raw)
        .map_err(|e| McpError::Transport(format!("parse oauth tokens {}: {e}", path.display())))?;
    Ok(Some(tokens))
}

pub fn save_tokens(server_name: &str, tokens: &StoredTokens) -> Result<(), McpError> {
    let dir = data_dir().join(SERVICE_DIR);
    std::fs::create_dir_all(&dir)
        .map_err(|e| McpError::Transport(format!("create {}: {e}", dir.display())))?;
    let path = token_path(server_name);
    let raw = serde_json::to_string_pretty(tokens)
        .map_err(|e| McpError::Transport(format!("serialize oauth tokens: {e}")))?;
    std::fs::write(&path, raw.as_bytes())
        .map_err(|e| McpError::Transport(format!("write {}: {e}", path.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&path, perms);
        }
    }
    Ok(())
}

pub fn delete_tokens(server_name: &str) {
    let path = token_path(server_name);
    let _ = std::fs::remove_file(path);
}
