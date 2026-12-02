//! 独立 batch LSP：spawn language server（rust-analyzer / typescript-language-server），
//! 批量拉取 `textDocument/references` 写入 `index_lsp_locations`。
//!
//! 不依赖 VS Code IDE 桥；language server 未安装时静默跳过。
//! 命令覆盖：`LAJI_RUST_ANALYZER`、`LAJI_TYPESCRIPT_LS`（默认可执行名在 PATH）。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tracing::{debug, info, warn};

use crate::db::SymbolRow;
use crate::Indexer;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_OPEN_BYTES: u64 = 512 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum LangServerKind {
    RustAnalyzer,
    TypescriptLs,
}

struct ServerSpec {
    kind: LangServerKind,
    program: String,
    args: Vec<String>,
}

/// 索引完成后 batch 预热；按语言分组，每种语言起一个 LSP 进程。
pub fn warm_batch_references_blocking(
    indexer: &Indexer,
    workspace: &Path,
    symbols: &[SymbolRow],
    max_symbols: usize,
) {
    if max_symbols == 0 || symbols.is_empty() {
        return;
    }
    let mut by_lang: HashMap<LangServerKind, Vec<&SymbolRow>> = HashMap::new();
    for sym in symbols.iter().take(max_symbols) {
        let Some(kind) = language_server_for_path(&sym.path) else {
            continue;
        };
        by_lang.entry(kind).or_default().push(sym);
    }
    let mut total = 0usize;
    for (kind, syms) in by_lang {
        let Some(spec) = resolve_server(kind) else {
            debug!(?kind, "batch lsp: server not found in PATH");
            continue;
        };
        match BatchSession::start(workspace, &spec) {
            Ok(mut session) => {
                let n = session.warm_symbols(indexer, workspace, syms);
                total += n;
                let _ = session.shutdown();
            }
            Err(e) => {
                warn!(?kind, error = %e, "batch lsp session failed");
            }
        }
    }
    if total > 0 {
        info!(warmed = total, "batch lsp reference cache updated");
    }
}

fn language_server_for_path(path: &str) -> Option<LangServerKind> {
    let ext = Path::new(path).extension()?.to_str()?;
    match ext {
        "rs" => Some(LangServerKind::RustAnalyzer),
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => {
            Some(LangServerKind::TypescriptLs)
        }
        _ => None,
    }
}

fn resolve_server(kind: LangServerKind) -> Option<ServerSpec> {
    match kind {
        LangServerKind::RustAnalyzer => {
            let program = std::env::var("LAJI_RUST_ANALYZER")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "rust-analyzer".into());
            if !command_exists(&program) {
                return None;
            }
            Some(ServerSpec {
                kind,
                program,
                args: Vec::new(),
            })
        }
        LangServerKind::TypescriptLs => {
            let program = std::env::var("LAJI_TYPESCRIPT_LS")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "typescript-language-server".into());
            if !command_exists(&program) {
                return None;
            }
            Some(ServerSpec {
                kind,
                program,
                args: vec!["--stdio".into()],
            })
        }
    }
}

fn command_exists(program: &str) -> bool {
    Command::new(program)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

struct BatchSession {
    _child: Child,
    stdin: std::process::ChildStdin,
    stdout: std::io::BufReader<std::process::ChildStdout>,
    next_id: i64,
    open_versions: HashMap<String, i32>,
}

impl BatchSession {
    fn start(workspace: &Path, spec: &ServerSpec) -> laji_core::AgentResult<Self> {
        let mut child = Command::new(&spec.program)
            .args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .current_dir(workspace)
            .spawn()
            .map_err(|e| laji_core::AgentError::Other(format!("spawn {}: {e}", spec.program)))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| laji_core::AgentError::Other("lsp: stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| laji_core::AgentError::Other("lsp: stdout unavailable".into()))?;
        let root_uri = path_to_uri(workspace);
        let mut session = Self {
            _child: child,
            stdin,
            stdout: std::io::BufReader::new(stdout),
            next_id: 1,
            open_versions: HashMap::new(),
        };
        let id = session.next_id;
        session.next_id += 1;
        session.send_request(
            id,
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": root_uri,
                "capabilities": {},
                "workspaceFolders": [{
                    "uri": root_uri,
                    "name": workspace.file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("workspace")
                }]
            }),
        )?;
        let _ = session.read_response(id, REQUEST_TIMEOUT)?;
        session.send_notification("initialized", json!({}))?;
        Ok(session)
    }

    fn warm_symbols(
        &mut self,
        indexer: &Indexer,
        workspace: &Path,
        symbols: Vec<&SymbolRow>,
    ) -> usize {
        let mut warmed = 0usize;
        for sym in symbols {
            if self.warm_one(indexer, workspace, sym).unwrap_or(false) {
                warmed += 1;
            }
        }
        warmed
    }

    fn warm_one(
        &mut self,
        indexer: &Indexer,
        workspace: &Path,
        sym: &SymbolRow,
    ) -> laji_core::AgentResult<bool> {
        let abs = workspace.join(&sym.path);
        let meta = std::fs::metadata(&abs).ok();
        if meta.as_ref().map(|m| m.len()).unwrap_or(0) > MAX_OPEN_BYTES {
            return Ok(false);
        }
        let text = match std::fs::read_to_string(&abs) {
            Ok(t) => t,
            Err(_) => return Ok(false),
        };
        let uri = path_to_uri(&abs);
        let lang_id = language_id_for_path(&sym.path);
        self.ensure_open(&uri, lang_id, &text)?;
        let (line, character) = symbol_position(&text, sym.start_line, &sym.name);
        let id = self.next_id;
        self.next_id += 1;
        self.send_request(
            id,
            "textDocument/references",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
                "context": { "includeDeclaration": true }
            }),
        )?;
        let result = match self.read_response(id, Duration::from_secs(12)) {
            Ok(v) => v,
            Err(_) => return Ok(false),
        };
        let locs = parse_locations(workspace, &result);
        if locs.is_empty() {
            return Ok(false);
        }
        indexer.store_lsp_cache(
            workspace,
            &sym.path,
            sym.start_line,
            1,
            "references",
            &sym.name,
            &locs,
        )?;
        Ok(true)
    }

    fn ensure_open(
        &mut self,
        uri: &str,
        language_id: &str,
        text: &str,
    ) -> laji_core::AgentResult<()> {
        let version = {
            let ver = self.open_versions.entry(uri.to_string()).or_insert(0);
            *ver += 1;
            *ver
        };
        self.send_notification(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": uri,
                    "languageId": language_id,
                    "version": version,
                    "text": text
                }
            }),
        )
    }

    fn shutdown(&mut self) -> laji_core::AgentResult<()> {
        let id = self.next_id;
        self.next_id += 1;
        let _ = self.send_request(id, "shutdown", json!(null));
        let _ = self.read_response(id, Duration::from_secs(5));
        let _ = self.send_notification("exit", json!(null));
        Ok(())
    }

    fn send_request(&mut self, id: i64, method: &str, params: Value) -> laji_core::AgentResult<()> {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        write_message(&mut self.stdin, &msg)
    }

    fn send_notification(&mut self, method: &str, params: Value) -> laji_core::AgentResult<()> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        write_message(&mut self.stdin, &msg)
    }

    fn read_response(
        &mut self,
        expect_id: i64,
        timeout: Duration,
    ) -> laji_core::AgentResult<Value> {
        let deadline = Instant::now() + timeout;
        loop {
            if Instant::now() > deadline {
                return Err(laji_core::AgentError::Other("lsp response timeout".into()));
            }
            let msg = read_message(&mut self.stdout)
                .map_err(|e| laji_core::AgentError::Other(format!("lsp read: {e}")))?;
            if msg.get("method").is_some() && msg.get("id").is_none() {
                continue;
            }
            if msg.get("id").and_then(|v| v.as_i64()) == Some(expect_id) {
                if let Some(err) = msg.get("error") {
                    return Err(laji_core::AgentError::Other(format!("lsp error: {err}")));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }
}

fn language_id_for_path(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|e| e.to_str()) {
        Some("rs") => "rust",
        Some("tsx") => "typescriptreact",
        Some("jsx") => "javascriptreact",
        Some("ts" | "mts" | "cts") => "typescript",
        Some("js" | "mjs" | "cjs") => "javascript",
        _ => "plaintext",
    }
}

fn symbol_position(text: &str, start_line: u32, name: &str) -> (u32, u32) {
    let idx = start_line.saturating_sub(1) as usize;
    let line = text.lines().nth(idx).unwrap_or("");
    let short = name
        .rsplit("::")
        .next()
        .unwrap_or(name)
        .rsplit('.')
        .next()
        .unwrap_or(name);
    let col = line.find(short).unwrap_or(0) as u32;
    (idx as u32, col)
}

fn parse_locations(workspace: &Path, result: &Value) -> Vec<(String, u32, u32)> {
    let Some(arr) = result.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for loc in arr {
        let Some(uri) = loc.get("uri").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(rel) = uri_to_rel(workspace, uri) else {
            continue;
        };
        let line = loc
            .pointer("/range/start/line")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32
            + 1;
        let col = loc
            .pointer("/range/start/character")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32
            + 1;
        out.push((rel, line, col));
    }
    out
}

pub(crate) fn path_to_uri(path: &Path) -> String {
    let abs = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mut s = abs.to_string_lossy().replace('\\', "/");
    if s.len() > 1 && s.as_bytes()[1] == b':' {
        s = format!("/{s}");
    }
    format!("file://{s}")
}

fn uri_to_rel(workspace: &Path, uri: &str) -> Option<String> {
    let path_part = uri.strip_prefix("file://")?;
    let abs = if path_part.starts_with('/') && path_part.as_bytes().get(2) == Some(&b':') {
        PathBuf::from(&path_part[1..])
    } else {
        PathBuf::from(path_part)
    };
    let ws = workspace
        .canonicalize()
        .unwrap_or_else(|_| workspace.to_path_buf());
    let abs = abs.canonicalize().ok()?;
    abs.strip_prefix(&ws)
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
}

fn write_message(w: &mut impl Write, msg: &Value) -> laji_core::AgentResult<()> {
    let body = serde_json::to_string(msg)
        .map_err(|e| laji_core::AgentError::Other(format!("lsp json encode: {e}")))?;
    write!(w, "Content-Length: {}\r\n\r\n{}", body.len(), body)
        .map_err(|e| laji_core::AgentError::Other(format!("lsp write: {e}")))?;
    w.flush()
        .map_err(|e| laji_core::AgentError::Other(format!("lsp flush: {e}")))?;
    Ok(())
}

fn read_message(r: &mut impl Read) -> std::io::Result<Value> {
    let mut len: Option<usize> = None;
    loop {
        let mut line = String::new();
        read_line(r, &mut line)?;
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some(rest) = line.strip_prefix("Content-Length:") {
            len = Some(
                rest.trim()
                    .parse()
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?,
            );
        }
    }
    let n = len.ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "missing Content-Length")
    })?;
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf)?;
    let msg: Value = serde_json::from_slice(&buf)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    Ok(msg)
}

fn read_line(r: &mut impl Read, buf: &mut String) -> std::io::Result<()> {
    buf.clear();
    let mut byte = [0u8; 1];
    loop {
        r.read_exact(&mut byte)?;
        if byte[0] == b'\n' {
            break;
        }
        buf.push(byte[0] as char);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_to_uri_and_back() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("src/lib.rs");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, "fn main() {}").unwrap();
        let uri = path_to_uri(&f);
        assert!(uri.starts_with("file://"));
        let rel = uri_to_rel(tmp.path(), &uri).unwrap();
        assert!(rel.replace('\\', "/").ends_with("src/lib.rs"));
    }

    #[test]
    fn symbol_position_finds_column() {
        let text = "pub fn allocate_budget(b: &ContextBudget) -> usize { b.rules_chars }";
        let (line, col) = symbol_position(text, 1, "allocate_budget");
        assert_eq!(line, 0);
        assert!(col > 0);
    }
}
