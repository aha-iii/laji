//! 审计旁路：安全命中的落库接口。
//!
//! 这里只定义 **trait**，不绑定存储。daemon 侧由 `laji-runtime` 适配到既有
//! `AuditLog`（同一个 `audit.jsonl`），CLI / 测试可用 [`JsonlAuditSink`]。
//!
//! 写失败只 `warn`：审计是旁路，不能成为可用性单点。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::domain::{SecurityRequest, SecurityVerdict};

/// **Port**：安全决策落库。
pub trait SecurityAuditSink: Send + Sync {
    fn record(&self, req: &SecurityRequest<'_>, verdict: &SecurityVerdict);
}

/// 丢弃全部记录（安全域关闭时使用）。
#[derive(Debug, Default)]
pub struct NoopAuditSink;

impl SecurityAuditSink for NoopAuditSink {
    fn record(&self, _req: &SecurityRequest<'_>, _verdict: &SecurityVerdict) {}
}

/// 独立 JSONL 文件实现：一行一次命中。
#[derive(Debug)]
pub struct JsonlAuditSink {
    path: PathBuf,
    file: Mutex<Option<std::fs::File>>,
}

impl JsonlAuditSink {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            file: Mutex::new(None),
        }
    }
}

impl SecurityAuditSink for JsonlAuditSink {
    fn record(&self, req: &SecurityRequest<'_>, verdict: &SecurityVerdict) {
        let Some(decisive) = verdict.decisive() else {
            return;
        };
        let line = serde_json::json!({
            "ts_ms": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
            "kind": "security_decision",
            "run_id": req.run_id,
            "tool": req.tool_name,
            "gate": decisive.gate,
            "enforcement": decisive.enforcement.as_str(),
            "risk": decisive.risk.as_str(),
            "rule": decisive.rule,
            "hits": verdict.findings.iter().map(|f| f.gate).collect::<Vec<_>>(),
        })
        .to_string();

        let mut guard = match self.file.lock() {
            Ok(g) => g,
            Err(_) => {
                tracing::warn!("security audit mutex poisoned; dropping record");
                return;
            }
        };
        if guard.is_none() {
            if let Some(parent) = self.path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
            {
                Ok(f) => *guard = Some(f),
                Err(e) => {
                    tracing::warn!(path = %self.path.display(), error = %e, "cannot open security audit log");
                    return;
                }
            }
        }
        if let Some(f) = guard.as_mut() {
            if let Err(e) = writeln!(f, "{line}") {
                tracing::warn!(error = %e, "security audit write failed");
            }
        }
    }
}

/// 便捷：指向某目录下的 `security.jsonl`。
pub fn jsonl_in(dir: &Path) -> JsonlAuditSink {
    JsonlAuditSink::new(dir.join("security.jsonl"))
}
