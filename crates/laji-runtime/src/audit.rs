//! 审计日志：append-only JSONL，一行一个事件。
//!
//! 记录范围：状态变更、工具调用（含参数与结果摘要）、审批请求、错误、指标。
//! **不记录** `AssistantDelta`（正文量大且对审计无意义）与任何 API key。
//!
//! 写失败只记 warn，不影响 Run：审计是旁路，不能成为可用性单点。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use laji_protocol::v1::{run_event::Payload, RunEvent};
use serde_json::json;
use tracing::warn;

/// 写入 `audit.jsonl` 的单条记录中，工具参数 / 输出保留的最大字符数。
const FIELD_CAP: usize = 2_000;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 读取一行审计记录的 `ts_ms`；格式不认识时返回 `None`（调用方按「保留」处理）。
fn line_ts_ms(line: &str) -> Option<i64> {
    serde_json::from_str::<serde_json::Value>(line)
        .ok()?
        .get("ts_ms")?
        .as_i64()
}

#[derive(Clone)]
pub struct AuditLog {
    path: PathBuf,
    file: Arc<Mutex<Option<std::fs::File>>>,
}

impl AuditLog {
    /// 惰性打开：首次写入时创建文件，避免 daemon 启动阶段因目录问题失败。
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            file: Arc::new(Mutex::new(None)),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 旁路诊断行（不占用 RunEvent seq），便于排查 spawn / 子 Run 卡住等问题。
    pub fn record_diagnostic(&self, run_id: &str, phase: &str, detail: serde_json::Value) {
        let ts_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let line = json!({
            "ts_ms": ts_ms,
            "run_id": run_id,
            "kind": "diagnostic",
            "phase": phase,
            "detail": detail,
        })
        .to_string();
        self.append_line(&line);
    }

    fn append_line(&self, line: &str) {
        let mut guard = match self.file.lock() {
            Ok(g) => g,
            Err(_) => {
                warn!("audit log mutex poisoned; dropping record");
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
                    warn!(path = %self.path.display(), error = %e, "cannot open audit log");
                    return;
                }
            }
        }
        if let Some(f) = guard.as_mut() {
            let safe = laji_security::redact::redact_secrets(line);
            if let Err(e) = writeln!(f, "{safe}") {
                warn!(error = %e, "audit write failed");
            }
        }
    }

    pub fn record(&self, event: &RunEvent) {
        let Some(line) = Self::to_line(event) else {
            return;
        };
        self.append_line(&line);
    }

    /// 按时间修剪：丢掉早于 `keep_days` 天的行。`0` = 永久保留，直接返回。
    ///
    /// 在 daemon 启动时调用一次。只做**按时间**的修剪，不按大小滚动——审计的价值在
    /// 于「事后可追溯多久」，而不是「文件多大」。解析不出的行一律保留（宁可多留，
    /// 不可误删）。修剪后主动丢弃已有文件句柄，避免后续 append 写进被替换的 inode。
    pub fn prune_older_than(&self, keep_days: u32) {
        if keep_days == 0 {
            return;
        }
        let Ok(raw) = std::fs::read_to_string(&self.path) else {
            return;
        };
        let cutoff = now_ms() - i64::from(keep_days) * 86_400_000;
        let mut removed = 0usize;
        let kept: Vec<&str> = raw
            .lines()
            .filter(|line| {
                let keep = line_ts_ms(line).map_or(true, |ts| ts >= cutoff);
                if !keep {
                    removed += 1;
                }
                keep
            })
            .collect();
        if removed == 0 {
            return;
        }
        if let Ok(mut guard) = self.file.lock() {
            *guard = None;
        }
        let mut out = kept.join("\n");
        if !out.is_empty() {
            out.push('\n');
        }
        if let Err(e) = std::fs::write(&self.path, out) {
            warn!(error = %e, "audit prune failed");
        }
    }

    fn to_line(event: &RunEvent) -> Option<String> {
        let base = |kind: &str, extra: serde_json::Value| {
            let mut v = json!({
                "ts_ms": event.timestamp_ms,
                "run_id": event.run_id,
                "seq": event.event_seq,
                "kind": kind,
            });
            if let (Some(obj), Some(ext)) = (v.as_object_mut(), extra.as_object()) {
                for (k, val) in ext {
                    obj.insert(k.clone(), val.clone());
                }
            }
            v.to_string()
        };
        match &event.payload {
            // 参数开始落的事件只是 UI 开场信号，不进审计记录。
            Some(Payload::ToolArgsStreaming(_)) => None,
            Some(Payload::StatusChanged(s)) => Some(base("status", json!({ "status": s.status }))),
            Some(Payload::ToolStarted(t)) => Some(base(
                "tool_started",
                json!({ "call_id": t.call_id, "tool": t.tool_name, "args": cap(&t.arguments_json) }),
            )),
            Some(Payload::ToolFinished(t)) => Some(base(
                "tool_finished",
                json!({ "call_id": t.call_id, "ok": t.ok, "bytes": t.output_bytes, "ms": t.duration_ms, "output": cap(&t.output) }),
            )),
            Some(Payload::ApprovalRequested(a)) => Some(base(
                "approval_requested",
                json!({ "call_id": a.call_id, "tool": a.tool_name, "reason": a.reason, "args": cap(&a.arguments_json) }),
            )),
            Some(Payload::Metrics(m)) => Some(base(
                "metrics",
                json!({
                    "in": m.input_tokens, "out": m.output_tokens, "tools": m.tool_calls, "wall_ms": m.wall_ms,
                    "cost_micros": m.cost_usd_micros, "cache_read": m.cache_read_tokens, "cached": m.cached,
                    "profile": m.profile, "model_calls": m.model_calls
                }),
            )),
            Some(Payload::ModelFallback(f)) => Some(base(
                "model_fallback",
                json!({
                    "from": f.from_profile, "to": f.to_profile, "from_model": f.from_model,
                    "to_model": f.to_model, "reason": cap(&f.reason)
                }),
            )),
            Some(Payload::McpConnectorExcluded(m)) => Some(base(
                "mcp_connector_excluded",
                json!({
                    "server": m.server, "tool": m.tool_name, "tools_removed": m.tools_removed,
                    "reason": cap(&m.reason)
                }),
            )),
            Some(Payload::Error(e)) => Some(base(
                "error",
                json!({ "code": e.code, "message": e.message }),
            )),
            // 只记路径与类别，不记内容：内容在 checkpoint 表里。
            Some(Payload::FilesChanged(f)) => Some(base(
                "files_changed",
                json!({
                    "checkpoint_id": f.checkpoint_id,
                    "summary": f.is_summary,
                    "files": f.files.iter().map(|c| json!({
                        "path": c.path, "kind": c.kind, "add": c.added_lines, "del": c.removed_lines
                    })).collect::<Vec<_>>(),
                }),
            )),
            Some(Payload::ContextCompacted(c)) => Some(base(
                "context_compacted",
                json!({
                    "before": c.before_tokens, "after": c.after_tokens,
                    "msgs_before": c.messages_before, "msgs_after": c.messages_after,
                    "by_model": c.summarized_by_model
                }),
            )),
            Some(Payload::MemoryWritten(m)) => Some(base(
                "memory_written",
                json!({
                    "action": m.action, "outcome": m.outcome,
                    "note": m.note, "entry_id": m.entry_id, "reason": m.reason
                }),
            )),
            Some(Payload::ContextBreakdown(b)) => Some(base(
                "context_breakdown",
                json!({
                    "pressure": b.request_pressure_tokens,
                    "ratio": b.pressure_ratio,
                    "from_provider": b.estimated_from_provider,
                    "actions": b.recent_actions,
                }),
            )),
            Some(Payload::ToolResultPruned(p)) => Some(base(
                "tool_result_pruned",
                json!({
                    "call_id": p.call_id,
                    "chars_before": p.chars_before,
                    "chars_after": p.chars_after,
                    "original_hash": p.original_hash,
                }),
            )),
            Some(Payload::CheckpointRestored(r)) => Some(base(
                "checkpoint_restored",
                json!({
                    "checkpoint_id": r.checkpoint_id, "undo_checkpoint_id": r.undo_checkpoint_id,
                    "restored": r.restored, "deleted": r.deleted, "skipped": r.skipped, "failed": r.failed
                }),
            )),
            Some(Payload::SubagentStarted(s)) => Some(base(
                "subagent_started",
                json!({ "child_run_id": s.child_run_id, "kind": s.kind, "task": cap(&s.task) }),
            )),
            Some(Payload::SubagentFinished(s)) => Some(base(
                "subagent_finished",
                json!({ "child_run_id": s.child_run_id, "status": s.status, "summary_len": s.summary_len }),
            )),
            // 计划正文本身是模型输出，不落审计；只记有计划提出与用户决定。
            Some(Payload::PlanProposed(p)) => Some(base(
                "plan_proposed",
                json!({ "call_id": p.call_id, "plan_len": p.plan_markdown.len() }),
            )),
            Some(Payload::PlanResolved(p)) => Some(base(
                "plan_resolved",
                json!({ "approved": p.approved, "continuation_run_id": p.continuation_run_id, "edited": p.edited }),
            )),
            Some(Payload::TodosUpdated(t)) => Some(base(
                "todos_updated",
                json!({ "count": t.todos.len(), "todos": t.todos.iter().map(|i| json!({"id": i.id, "status": i.status, "content": cap(&i.content)})).collect::<Vec<_>>() }),
            )),
            Some(Payload::QueryRefined(q)) => Some(base(
                "query_refined",
                json!({
                    "search_queries": q.search_queries,
                    "intent": q.intent,
                    "by_model": q.by_model,
                }),
            )),
            Some(Payload::IntentRouted(r)) => Some(base(
                "intent_routed",
                json!({
                    "requested_surface": r.requested_surface,
                    "effective_surface": r.effective_surface,
                    "intent": r.intent,
                    "tier": r.tier,
                    "reasons": r.reasons,
                    "suppress_repo_tools": r.suppress_repo_tools,
                }),
            )),
            Some(Payload::QueryClarificationRequested(q)) => Some(base(
                "query_clarification_requested",
                json!({ "question": cap(&q.question) }),
            )),
            Some(Payload::ModeSwitchRequested(m)) => Some(base(
                "mode_switch_requested",
                json!({ "call_id": m.call_id, "target_mode": m.target_mode, "reason": cap(&m.reason) }),
            )),
            Some(Payload::ModeSwitchResolved(m)) => Some(base(
                "mode_switch_resolved",
                json!({
                    "approved": m.approved,
                    "target_mode": m.target_mode,
                    "continuation_run_id": m.continuation_run_id,
                }),
            )),
            Some(Payload::QuestionsProposed(q)) => Some(base(
                "questions_proposed",
                json!({
                    "call_id": q.call_id,
                    "prompt": cap(&q.prompt),
                    "options": q.options.len(),
                }),
            )),
            Some(Payload::QuestionsResolved(q)) => Some(base(
                "questions_resolved",
                json!({ "call_id": q.call_id, "skipped": q.skipped, "answer": cap(&q.answer) }),
            )),
            Some(Payload::BudgetLimitReached(b)) => Some(base(
                "budget_limit_reached",
                json!({
                    "tool_calls_used": b.tool_calls_used,
                    "max_tool_calls": b.max_tool_calls,
                    "limit_kind": b.limit_kind,
                }),
            )),
            Some(Payload::MediaAttached(m)) => Some(base(
                "media_attached",
                json!({
                    "path": cap(&m.path),
                    "mime_type": m.mime_type,
                    "source": m.source,
                    "bytes": m.bytes,
                }),
            )),
            Some(Payload::MediaRejected(m)) => Some(base(
                "media_rejected",
                json!({ "path": cap(&m.path), "reason": cap(&m.reason) }),
            )),
            // 正文与推理正文都不落审计：量大且对审计无意义。
            // ReasoningFinished 同属展示层标记（推理段收口的行内提示），不是状态变更，不记。
            Some(Payload::AssistantDelta(_))
            | Some(Payload::ToolOutputDelta(_))
            | Some(Payload::ToolProgress(_))
            | Some(Payload::ReasoningFinished(_))
            | None => None,
        }
    }
}

fn cap(s: &str) -> String {
    if s.chars().count() <= FIELD_CAP {
        return s.to_string();
    }
    let mut out: String = s.chars().take(FIELD_CAP).collect();
    out.push('…');
    out
}

/// 把安全域命中写进**同一份** `audit.jsonl`（不另开文件，避免两条审计流对不上）。
///
/// 只记归因与命中的规则，不记被拦截的正文内容。
pub struct AuditLogSecuritySink {
    log: AuditLog,
}

impl AuditLogSecuritySink {
    pub fn new(log: AuditLog) -> Self {
        Self { log }
    }
}

impl laji_security::audit::SecurityAuditSink for AuditLogSecuritySink {
    fn record(
        &self,
        req: &laji_security::SecurityRequest<'_>,
        verdict: &laji_security::SecurityVerdict,
    ) {
        let Some(decisive) = verdict.decisive() else {
            return;
        };
        self.log.record_diagnostic(
            req.run_id,
            "security",
            json!({
                "tool": req.tool_name,
                "gate": decisive.gate,
                "enforcement": decisive.enforcement.as_str(),
                "risk": decisive.risk.as_str(),
                "rule": cap(&decisive.rule),
                "hits": verdict.findings.iter().map(|f| f.gate).collect::<Vec<_>>(),
            }),
        );
    }
}
