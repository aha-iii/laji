//! mens0 / Memory V3 可观测：按 session 落盘 JSONL（recall、写入、CommitSession、inject）。
//!
//! 路径：`{data_dir}/memory-ops/{session_root}.jsonl`。启用条件见 [`DaemonSection::memory_ops_log_enabled`]。

use std::fs::{create_dir_all, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::data_dir;
use crate::ports::model_log::current_model_log_context;

static SEQ: Mutex<u32> = Mutex::new(0);
static BACKEND: OnceLock<String> = OnceLock::new();

/// 进程启动时设置（`mens0_embedded` / `legacy`），写入每条 audit 行。
pub fn set_memory_backend_label(label: &str) {
    let _ = BACKEND.set(label.to_string());
}

fn backend_label() -> &'static str {
    BACKEND.get().map(|s| s.as_str()).unwrap_or("unknown")
}

/// 与 model-interactions 相同的 session 文件名规则。
pub fn session_memory_ops_basename(session_root: &str) -> String {
    let safe: String = session_root
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{}.jsonl", if safe.is_empty() { "_orphan" } else { &safe })
}

pub fn memory_ops_dir() -> PathBuf {
    data_dir().join("memory-ops")
}

pub fn memory_ops_path(session_root: &str) -> PathBuf {
    memory_ops_dir().join(session_memory_ops_basename(session_root))
}

/// 单条审计事件；`detail` 为 kind 相关 JSON。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryOpsRecord {
    pub ts_ms: i64,
    pub seq: u32,
    pub session_root: String,
    pub run_id: String,
    pub backend: String,
    pub kind: String,
    pub detail: Value,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn next_seq() -> u32 {
    let mut g = SEQ.lock().unwrap_or_else(|e| e.into_inner());
    *g = g.saturating_add(1);
    *g
}

fn resolve_session_run() -> (String, String) {
    if let Some(ctx) = current_model_log_context() {
        return (ctx.session_root, ctx.run_id);
    }
    ("_orphan".into(), "_orphan".into())
}

/// 调用点显式提供的上下文：覆盖 session/run，并在 `detail` 中补充 workspace/turn。
pub struct MemoryOpsContext<'a> {
    pub session_id: &'a str,
    pub run_id: Option<&'a str>,
    pub workspace_key: &'a str,
    pub turn: Option<u32>,
}

/// Append 一条 memory-ops 行；失败时静默（不阻塞 Run）。
pub fn append_memory_ops(kind: &'static str, detail: Value) {
    append_memory_ops_ctx(kind, detail, None);
}

/// 带上下文的 Append：`Some(ctx)` 时以 `ctx.session_id` 为 session_root，
/// `run_id` 缺省回填为 `session_id`，并在 `detail` 内补 `ctx` 子对象；
/// `None` 时与 [`append_memory_ops`] 行为一致。
pub fn append_memory_ops_ctx(
    kind: &'static str,
    detail: Value,
    ctx: Option<&MemoryOpsContext<'_>>,
) {
    if !memory_ops_enabled_globally() {
        return;
    }
    match ctx {
        None => {
            let (session_root, run_id) = resolve_session_run();
            append_memory_ops_for_session(&session_root, &run_id, kind, detail);
        }
        Some(ctx) => {
            let run_id = ctx.run_id.unwrap_or(ctx.session_id);
            let mut ctx_obj = serde_json::Map::new();
            ctx_obj.insert(
                "workspace_key".to_string(),
                Value::String(ctx.workspace_key.to_string()),
            );
            if let Some(turn) = ctx.turn {
                ctx_obj.insert("turn".to_string(), Value::Number(turn.into()));
            }
            let ctx_value = Value::Object(ctx_obj);
            let detail = match detail {
                Value::Object(mut map) => {
                    map.insert("ctx".to_string(), ctx_value);
                    Value::Object(map)
                }
                other => {
                    let mut map = serde_json::Map::new();
                    map.insert("value".to_string(), other);
                    map.insert("ctx".to_string(), ctx_value);
                    Value::Object(map)
                }
            };
            append_memory_ops_for_session(ctx.session_id, run_id, kind, detail);
        }
    }
}

/// 显式 session（如 Run 终态 commit，task-local 可能已 tear down）。
pub fn append_memory_ops_for_session(
    session_root: &str,
    run_id: &str,
    kind: &'static str,
    detail: Value,
) {
    if !memory_ops_enabled_globally() {
        return;
    }
    let record = MemoryOpsRecord {
        ts_ms: now_ms(),
        seq: next_seq(),
        session_root: session_root.to_string(),
        run_id: run_id.to_string(),
        backend: backend_label().to_string(),
        kind: kind.to_string(),
        detail,
    };
    let line = match serde_json::to_string(&record) {
        Ok(s) => s,
        Err(_) => return,
    };
    let path = memory_ops_path(session_root);
    if let Some(parent) = path.parent() {
        let _ = create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

static ENABLED: OnceLock<bool> = OnceLock::new();

/// Host 启动时注入；未设置时默认 debug 构建开启。
pub fn init_memory_ops_enabled(enabled: bool) {
    let _ = ENABLED.set(enabled);
}

fn memory_ops_enabled_globally() -> bool {
    *ENABLED.get().unwrap_or(&cfg!(debug_assertions))
}

/// 读取 session 全部行（CLI replay / UI）。
pub fn read_memory_ops_session(session_root: &str) -> std::io::Result<Vec<MemoryOpsRecord>> {
    let path = memory_ops_path(session_root);
    let text = std::fs::read_to_string(path)?;
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(row) = serde_json::from_str::<MemoryOpsRecord>(line) {
            out.push(row);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basename_sanitizes() {
        assert_eq!(
            session_memory_ops_basename("run-abc_123"),
            "run-abc_123.jsonl"
        );
        assert!(session_memory_ops_basename("a/b").contains('_'));
    }

    #[test]
    fn ctx_writes_to_session_file_and_backfills_run_id() {
        init_memory_ops_enabled(true);
        if !memory_ops_enabled_globally() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("laji-memory-ops-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::env::set_var("LAJI_DATA_DIR", &dir);

        let ctx = MemoryOpsContext {
            session_id: "sess-xyz",
            run_id: None,
            workspace_key: "ws1",
            turn: Some(3),
        };
        append_memory_ops_ctx("test.kind", serde_json::json!({ "a": 1 }), Some(&ctx));

        let rows = read_memory_ops_session("sess-xyz").expect("session file exists");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].session_root, "sess-xyz");
        assert_eq!(rows[0].run_id, "sess-xyz");
        let ctx_value = rows[0].detail.get("ctx").expect("ctx present");
        assert_eq!(ctx_value["workspace_key"], "ws1");
        assert_eq!(ctx_value["turn"], 3);

        std::env::remove_var("LAJI_DATA_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
