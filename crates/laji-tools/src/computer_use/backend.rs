//! Layered, pluggable Computer Use backend abstraction for Laji.
//!
//! Keeps `builtin:computer_use` decoupled from any single desktop engine:
//! - `FlickMcpBackend` (`"flick_mcp"`): delegates full tasks over MCP stdio to
//!   the bundled `flick mcp` binary (single source of truth, zero duplicated
//!   engine code).
//! - `BuiltinHelperBackend` (`"builtin"`): represents Laji's bundled native
//!   helper (`laji-cu`) as the guaranteed fallback.
//! - Third-party backends (e.g. DeskDive, Freefall, remote sandboxes) can be
//!   registered at runtime via [`BackendRegistry::register`].
//!
//! Selection is controlled by `LAJI_CU_BACKEND` (`auto` | `flick_mcp` |
//! `builtin` | `<custom-id>`). Default `auto` prefers `flick_mcp` when the
//! `flick` binary is available and otherwise falls back to `builtin`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

const MCP_INIT_TIMEOUT: Duration = Duration::from_secs(10);
const MCP_RUN_TIMEOUT: Duration = Duration::from_secs(300);

/// Normalized outcome returned by any [`ComputerUseBackend`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendOutcome {
    pub backend: &'static str,
    pub summary: String,
    pub is_error: bool,
}

/// Pluggable contract for desktop Computer Use engines.
#[async_trait]
pub trait ComputerUseBackend: Send + Sync {
    /// Stable backend identifier (e.g. `"flick_mcp"`, `"builtin"`).
    fn id(&self) -> &'static str;

    /// Short human-readable description shown in diagnostics.
    fn description(&self) -> &'static str;

    /// Cheap local availability check (must not launch desktop sessions).
    fn is_available(&self) -> bool;

    /// Execute a high-level user-authorized desktop task.
    async fn run_task(&self, goal: &str) -> Result<BackendOutcome, String>;

    /// Lightweight status probe.
    async fn status(&self) -> Result<Value, String>;
}

/// Resolve the `flick` executable, checking bundled app resources first so
/// end users installing Laji get Flick automatically without separate setup.
pub fn resolve_flick_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("FLICK_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("flick"));
            candidates.push(dir.join("../Resources/flick"));
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest_dir.join("bin/flick"));
    // Sibling workspace dev checkout (`laji/../flick/target/release/flick`).
    if let Some(repo_root) = manifest_dir.parent().and_then(Path::parent) {
        if let Some(parent) = repo_root.parent() {
            candidates.push(parent.join("flick/target/release/flick"));
        }
    }
    for path in candidates {
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// Outbound MCP stdio backend targeting the standalone `flick mcp` server.
pub struct FlickMcpBackend {
    binary: Option<PathBuf>,
}

impl FlickMcpBackend {
    pub fn discover() -> Self {
        Self {
            binary: resolve_flick_binary(),
        }
    }

    pub fn with_binary(path: impl Into<PathBuf>) -> Self {
        Self {
            binary: Some(path.into()),
        }
    }
}

#[async_trait]
impl ComputerUseBackend for FlickMcpBackend {
    fn id(&self) -> &'static str {
        "flick_mcp"
    }

    fn description(&self) -> &'static str {
        "Bundled Flick standalone engine via MCP stdio (`flick mcp`)"
    }

    fn is_available(&self) -> bool {
        self.binary.as_ref().is_some_and(|p| p.is_file())
    }

    async fn status(&self) -> Result<Value, String> {
        let available = self.is_available();
        Ok(json!({
            "backend": self.id(),
            "available": available,
            "binary": self.binary.as_ref().map(|p| p.display().to_string()),
        }))
    }

    async fn run_task(&self, goal: &str) -> Result<BackendOutcome, String> {
        let bin = self
            .binary
            .as_ref()
            .filter(|p| p.is_file())
            .ok_or_else(|| "flick binary not found (bundle it or set FLICK_BIN)".to_string())?;
        let mut cmd = Command::new(bin);
        cmd.arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        // Point `flick mcp` at the co-located native driver (`flick-cu` or `laji-cu`)
        // so bundled Laji releases work without a separate Flick installation.
        if std::env::var_os("FLICK_CU_BIN").is_none() {
            if let Some(dir) = bin.parent() {
                for name in ["flick-cu", "laji-cu"] {
                    let candidate = dir.join(name);
                    if candidate.is_file() {
                        cmd.env("FLICK_CU_BIN", candidate);
                        break;
                    }
                }
            }
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn flick mcp ({}): {e}", bin.display()))?;
        let mut stdin = child.stdin.take().ok_or("flick mcp missing stdin")?;
        let stdout = child.stdout.take().ok_or("flick mcp missing stdout")?;
        let mut lines = BufReader::new(stdout).lines();

        let init = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "laji", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        send_json_line(&mut stdin, &init).await?;
        let _ = read_reply(&mut lines, 1, MCP_INIT_TIMEOUT).await?;

        let note = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        });
        send_json_line(&mut stdin, &note).await?;

        let call = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "flick_run",
                "arguments": { "goal": goal }
            }
        });
        send_json_line(&mut stdin, &call).await?;
        let reply = read_reply(&mut lines, 2, MCP_RUN_TIMEOUT).await?;
        let _ = child.kill().await;

        let is_error = reply["isError"].as_bool().unwrap_or(false);
        let summary = reply["content"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|item| item["text"].as_str())
            .unwrap_or("")
            .to_string();
        Ok(BackendOutcome {
            backend: self.id(),
            summary,
            is_error,
        })
    }
}

async fn send_json_line(stdin: &mut tokio::process::ChildStdin, value: &Value) -> Result<(), String> {
    let mut raw = serde_json::to_vec(value).map_err(|e| format!("mcp encode failed: {e}"))?;
    raw.push(b'\n');
    stdin.write_all(&raw).await.map_err(|e| format!("mcp write failed: {e}"))?;
    stdin.flush().await.map_err(|e| format!("mcp flush failed: {e}"))
}

async fn read_reply(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    expected_id: u64,
    timeout: Duration,
) -> Result<Value, String> {
    tokio::time::timeout(timeout, async {
        while let Some(line) = lines.next_line().await.map_err(|e| format!("mcp read failed: {e}"))? {
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if v.get("id").and_then(Value::as_u64) != Some(expected_id) {
                continue;
            }
            if let Some(err) = v.get("error") {
                return Err(format!("flick mcp error: {err}"));
            }
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
        Err("flick mcp closed stdout before replying".to_string())
    })
    .await
    .map_err(|_| format!("flick mcp timed out after {timeout:?}"))?
}

/// Marker backend representing Laji's built-in `laji-cu` helper path.
pub struct BuiltinHelperBackend {
    helper: Option<PathBuf>,
}

impl BuiltinHelperBackend {
    pub fn new(helper: Option<PathBuf>) -> Self {
        Self { helper }
    }
}

#[async_trait]
impl ComputerUseBackend for BuiltinHelperBackend {
    fn id(&self) -> &'static str {
        "builtin"
    }

    fn description(&self) -> &'static str {
        "Laji built-in native helper (`laji-cu`)"
    }

    fn is_available(&self) -> bool {
        self.helper.as_ref().is_some_and(|p| p.is_file())
    }

    async fn status(&self) -> Result<Value, String> {
        Ok(json!({
            "backend": self.id(),
            "available": self.is_available(),
            "binary": self.helper.as_ref().map(|p| p.display().to_string()),
        }))
    }

    async fn run_task(&self, _goal: &str) -> Result<BackendOutcome, String> {
        Err("builtin helper executes step-by-step via ComputerUseTool".into())
    }
}

/// Thread-safe registry of pluggable Computer Use backends.
#[derive(Clone, Default)]
pub struct BackendRegistry {
    backends: Arc<RwLock<Vec<Arc<dyn ComputerUseBackend>>>>,
}

impl BackendRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Build a registry pre-populated with Flick MCP and Laji's built-in helper.
    pub fn with_builtins(helper: Option<PathBuf>) -> Self {
        let reg = Self::new();
        reg.register(Arc::new(FlickMcpBackend::discover()));
        reg.register(Arc::new(BuiltinHelperBackend::new(helper)));
        reg
    }

    /// Register or replace a backend plugin by its stable `id()`.
    pub fn register(&self, backend: Arc<dyn ComputerUseBackend>) {
        let mut list = self.backends.write().unwrap();
        if let Some(slot) = list.iter_mut().find(|b| b.id() == backend.id()) {
            *slot = backend;
        } else {
            list.push(backend);
        }
    }

    pub fn list(&self) -> Vec<(&'static str, &'static str, bool)> {
        self.backends
            .read()
            .unwrap()
            .iter()
            .map(|b| (b.id(), b.description(), b.is_available()))
            .collect()
    }

    /// Select the active backend according to `preference` (or `LAJI_CU_BACKEND`).
    /// `"auto"` prefers the first available external backend (`flick_mcp`), then `builtin`.
    pub fn select(&self, preference: Option<&str>) -> Option<Arc<dyn ComputerUseBackend>> {
        let env_pref = std::env::var("LAJI_CU_BACKEND").ok();
        let pref = preference
            .or(env_pref.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("auto");
        let list = self.backends.read().unwrap();
        if pref.eq_ignore_ascii_case("auto") {
            list.iter().find(|b| b.is_available()).cloned()
        } else {
            list.iter()
                .find(|b| b.id().eq_ignore_ascii_case(pref) && b.is_available())
                .cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockBackend {
        id: &'static str,
        available: bool,
    }

    #[async_trait]
    impl ComputerUseBackend for MockBackend {
        fn id(&self) -> &'static str {
            self.id
        }
        fn description(&self) -> &'static str {
            "mock backend"
        }
        fn is_available(&self) -> bool {
            self.available
        }
        async fn run_task(&self, goal: &str) -> Result<BackendOutcome, String> {
            Ok(BackendOutcome {
                backend: self.id,
                summary: format!("ran: {goal}"),
                is_error: false,
            })
        }
        async fn status(&self) -> Result<Value, String> {
            Ok(json!({ "backend": self.id, "available": self.available }))
        }
    }

    #[test]
    fn auto_prefers_first_available_and_falls_back() {
        let reg = BackendRegistry::new();
        reg.register(Arc::new(MockBackend { id: "flick_mcp", available: false }));
        reg.register(Arc::new(MockBackend { id: "builtin", available: true }));
        assert_eq!(reg.select(Some("auto")).unwrap().id(), "builtin");

        reg.register(Arc::new(MockBackend { id: "flick_mcp", available: true }));
        assert_eq!(reg.select(Some("auto")).unwrap().id(), "flick_mcp");
    }

    #[test]
    fn explicit_preference_honors_custom_plugin() {
        let reg = BackendRegistry::new();
        reg.register(Arc::new(MockBackend { id: "flick_mcp", available: true }));
        reg.register(Arc::new(MockBackend { id: "deskdive_mcp", available: true }));
        assert_eq!(reg.select(Some("deskdive_mcp")).unwrap().id(), "deskdive_mcp");
    }
}
