//! Run **事件面**（Event Egress）：protobuf ↔ JSON 持久化、broadcast、只读订阅 fan-out。
//!
//! 控制命令（Cancel / Approve）见 [`crate::control`]，不得经 EventBus 回灌。

mod subscriber;

pub use subscriber::{EventSubscriberRegistry, EventSubscription, RunEventSubscriber};

use std::collections::HashMap;
use std::sync::Arc;

use laji_core::StreamLimits;
use laji_core::{AgentResult, ChatMessage, SessionStore, StoredRunEvent, ToolInterrupt, ToolInterruptKind};
use laji_protocol::v1::{
    run_event, AssistantDelta, CheckpointRestored, ContextBreakdown, ContextCompacted, DeltaKind,
    FileChange, FilesChanged, IntentRouted, McpConnectorExcluded, MediaAttached, MediaRejected,
    MemoryWritten, ModeSwitchRequested, ModeSwitchResolved, ModelFallback, PlanProposed,
    PlanResolved, QueryClarificationRequested, QueryRefined, QuestionsOption, QuestionsProposed,
    QuestionsResolved, ReasoningFinished, RunError, RunMetrics, RunStatusChanged, SubagentFinished,
    SubagentStarted, TodoItem, TodosUpdated, ToolApprovalRequested, ToolCallFinished,
    ToolCallProgress, ToolCallStarted, ToolOutputDelta, ToolResultPruned,
};
use laji_protocol::v1::{RunEvent as ProtoRunEvent, RunStatus as ProtoRunStatus};
use serde_json::json;
use tokio::sync::{broadcast, RwLock};

use crate::audit::AuditLog;
use crate::stream_guard::clamp_proto_run_event_for_send;

pub type EventSender = broadcast::Sender<ProtoRunEvent>;

/// 单 Run broadcast 容量；消费方落后超过此数会收到 `Lagged` 并需按 seq 重连补齐。
const CHANNEL_CAPACITY: usize = 512;

/// 按 run_id 隔离的 broadcast 通道；StreamRun 订阅 live 事件。
#[derive(Clone, Default)]
pub struct EventBus {
    channels: Arc<RwLock<HashMap<String, EventSender>>>,
}

impl EventBus {
    pub async fn subscribe(&self, run_id: &str) -> broadcast::Receiver<ProtoRunEvent> {
        let mut map = self.channels.write().await;
        map.entry(run_id.to_string())
            .or_insert_with(|| broadcast::channel(CHANNEL_CAPACITY).0)
            .subscribe()
    }

    pub async fn publish(&self, event: ProtoRunEvent) {
        let map = self.channels.read().await;
        if let Some(tx) = map.get(&event.run_id) {
            let _ = tx.send(event);
        }
    }

    pub async fn close_run(&self, run_id: &str) {
        self.channels.write().await.remove(run_id);
    }
}

/// `AssistantDelta` 批量落盘阈值：既大幅减少 SQLite 锁与事务次数，又保证断电/回放延迟 ≤ 150ms。
const DELTA_BATCH_MAX_EVENTS: usize = 32;
const DELTA_BATCH_MAX_AGE: std::time::Duration = std::time::Duration::from_millis(150);

/// 追加 event 到 store 并 broadcast；`event_seq` 单调递增。
///
/// 一个 Run 只能存在一个写入器；通过 [`RunEventWriter::open`] 从 store 续号，
/// 保证 daemon 重启后的自愈事件不与历史 seq 冲突。
pub struct RunEventWriter {
    pub run_id: String,
    pub store: Arc<dyn SessionStore>,
    pub bus: EventBus,
    audit: Option<AuditLog>,
    seq: u64,
    stream_limits: StreamLimits,
    /// emit 成功后异步 fan-out；插件只读，不能改 seq。
    subscribers: Option<Arc<EventSubscriberRegistry>>,
    /// 待批量写入 SQLite 的高频 `AssistantDelta`；非 delta 事件、阈值或 Drop 时统一落盘。
    pending_deltas: Vec<StoredRunEvent>,
    pending_since: Option<std::time::Instant>,
}

impl RunEventWriter {
    /// 从 store 读取当前最大 seq 后续号。
    pub fn open(
        run_id: impl Into<String>,
        store: Arc<dyn SessionStore>,
        bus: EventBus,
        audit: Option<AuditLog>,
        stream_limits: StreamLimits,
    ) -> AgentResult<Self> {
        Self::open_with_subscribers(run_id, store, bus, audit, stream_limits, None)
    }

    pub fn open_with_subscribers(
        run_id: impl Into<String>,
        store: Arc<dyn SessionStore>,
        bus: EventBus,
        audit: Option<AuditLog>,
        stream_limits: StreamLimits,
        subscribers: Option<Arc<EventSubscriberRegistry>>,
    ) -> AgentResult<Self> {
        let run_id = run_id.into();
        let seq = store.last_event_seq(&run_id)?;
        Ok(Self {
            run_id,
            store,
            bus,
            audit,
            seq,
            stream_limits,
            subscribers,
            pending_deltas: Vec::new(),
            pending_since: None,
        })
    }

    /// 强制把缓冲中的 `AssistantDelta` 批量落盘到 SQLite。
    pub fn flush(&mut self) -> AgentResult<()> {
        if self.pending_deltas.is_empty() {
            return Ok(());
        }
        let batch = std::mem::take(&mut self.pending_deltas);
        self.pending_since = None;
        self.store.append_events_batch(&batch)
    }

    pub(crate) fn tool_batch_cursor(&mut self) -> AgentResult<u64> {
        self.flush()?;
        Ok(self.seq)
    }

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn prepare(
        &self,
        seq: u64,
        payload: run_event::Payload,
    ) -> (ProtoRunEvent, StoredRunEvent) {
        let mut event = ProtoRunEvent {
            run_id: self.run_id.clone(),
            event_seq: seq,
            timestamp_ms: Self::now_ms(),
            payload: Some(payload),
        };
        // 单次守卫（含字段裁剪、事件字节预算与 gRPC 16MiB 线长硬顶），避免对每个 token
        // 重复跑 3 遍序列化与克隆。
        clamp_proto_run_event_for_send(&mut event, &self.stream_limits);
        let stored = StoredRunEvent {
            run_id: self.run_id.clone(),
            event_seq: seq,
            timestamp_ms: event.timestamp_ms,
            payload_json: proto_payload_to_json(&event),
        };
        (event, stored)
    }

    pub async fn emit(&mut self, payload: run_event::Payload) -> AgentResult<u64> {
        // 事件 = 进度：刷新假死看门狗的心跳（内部节流，快速路径只碰原子量）。
        crate::watchdog::touch(&self.run_id);
        self.seq += 1;
        let (event, stored) = self.prepare(self.seq, payload);
        let is_delta = matches!(event.payload, Some(run_event::Payload::AssistantDelta(_)));
        if is_delta {
            if self.pending_deltas.is_empty() {
                self.pending_since = Some(std::time::Instant::now());
            }
            self.pending_deltas.push(stored);
            let age_exceeded = self
                .pending_since
                .is_some_and(|t| t.elapsed() >= DELTA_BATCH_MAX_AGE);
            if self.pending_deltas.len() >= DELTA_BATCH_MAX_EVENTS || age_exceeded {
                self.flush()?;
            }
        } else {
            // 非 delta 事件先冲刷已缓冲的 delta，保持 DB 内 event_seq 严格单调与即时可见。
            self.flush()?;
            self.store.append_event(&stored)?;
        }
        self.publish(event).await;
        Ok(self.seq)
    }

    async fn publish(&self, event: ProtoRunEvent) {
        if let Some(a) = &self.audit {
            a.record(&event);
        }
        if let Some(subs) = &self.subscribers {
            subs.dispatch(&event).await;
        }
        self.bus.publish(event).await;
    }

    /// A restart is visible to the stream only after the full recovery commits.
    pub(crate) async fn close_interrupted(
        &mut self,
        messages: Option<&[ChatMessage]>,
        message: &str,
    ) -> AgentResult<bool> {
        self.flush()?;
        let (error, stored_error) = self.prepare(
            self.seq + 1,
            run_event::Payload::Error(RunError {
                code: "daemon_restarted".into(),
                message: message.into(),
            }),
        );
        let (status, stored_status) = self.prepare(
            self.seq + 2,
            run_event::Payload::StatusChanged(RunStatusChanged {
                status: ProtoRunStatus::Failed as i32,
            }),
        );
        let committed = self.store.commit_interrupted_run(
            &self.run_id, messages, &[stored_error, stored_status],
        )?;
        if committed {
            self.seq = status.event_seq;
            self.publish(error).await;
            self.publish(status).await;
        }
        Ok(committed)
    }

    pub async fn status(&mut self, status: ProtoRunStatus) -> AgentResult<()> {
        self.emit(run_event::Payload::StatusChanged(RunStatusChanged {
            status: status as i32,
        }))
        .await?;
        Ok(())
    }

    pub async fn error(&mut self, code: &str, message: impl Into<String>) -> AgentResult<()> {
        self.emit(run_event::Payload::Error(RunError {
            code: code.into(),
            message: message.into(),
        }))
        .await?;
        Ok(())
    }
}

impl Drop for RunEventWriter {
    fn drop(&mut self) {
        let _ = self.flush();
    }
}

/// 持久化格式：紧凑 JSON，`type` 字段区分 payload。字段名一经发布不可改。
pub fn proto_payload_to_json(event: &ProtoRunEvent) -> String {
    match &event.payload {
        Some(run_event::Payload::StatusChanged(s)) => {
            json!({"type":"status","status": s.status}).to_string()
        }
        // kind 只在非 TEXT 时写出：已发布的 TEXT 事件没有该字段，保持字节级兼容。
        Some(run_event::Payload::AssistantDelta(d)) => {
            if d.kind == DeltaKind::Text as i32 {
                json!({"type":"assistant_delta","text": d.text_delta}).to_string()
            } else {
                json!({"type":"assistant_delta","text": d.text_delta, "kind": d.kind}).to_string()
            }
        }
        Some(run_event::Payload::ToolStarted(t)) => {
            let mut v = json!({
                "type":"tool_started","call_id": t.call_id, "tool": t.tool_name, "args": t.arguments_json,
                "preview": t.preview
            });
            // 空 = 模型没写或旧 daemon：省略字段，客户端自行回退到工具行标题。
            if !t.intent.is_empty() {
                v["intent"] = json!(t.intent);
            }
            v.to_string()
        }
        // 参数流式开场：只带名字，不带参数。time 线上据此提前立出工具行（Write · 准备中）。
        Some(run_event::Payload::ToolArgsStreaming(a)) => json!({
            "type":"tool_args_streaming","call_id": a.call_id, "tool": a.tool_name
        })
        .to_string(),
        Some(run_event::Payload::ToolFinished(t)) => json!({
            "type":"tool_finished","call_id": t.call_id, "ok": t.ok, "output": t.output,
            "bytes": t.output_bytes, "ms": t.duration_ms
        })
        .to_string(),
        Some(run_event::Payload::ToolOutputDelta(d)) => json!({
            "type":"tool_output_delta","call_id": d.call_id, "text": d.text_delta
        })
        .to_string(),
        Some(run_event::Payload::ToolProgress(p)) => json!({
            "type":"tool_progress","call_id": p.call_id, "phase": p.phase,
            "detail": p.detail, "done": p.done, "total": p.total
        })
        .to_string(),
        // 模型网关字段只在非零 / 非空时写出：已发布的 metrics 记录字节不变，旧 daemon 写的记录解码为 0。
        Some(run_event::Payload::Metrics(m)) => {
            let mut v = json!({
                "type":"metrics","input": m.input_tokens, "output": m.output_tokens, "tools": m.tool_calls, "wall_ms": m.wall_ms
            });
            if m.cost_usd_micros > 0 {
                v["cost_micros"] = json!(m.cost_usd_micros);
            }
            if m.cache_read_tokens > 0 {
                v["cache_read"] = json!(m.cache_read_tokens);
            }
            if m.cached {
                v["cached"] = json!(true);
            }
            if !m.profile.is_empty() {
                v["profile"] = json!(m.profile);
            }
            if m.model_calls > 0 {
                v["model_calls"] = json!(m.model_calls);
            }
            v.to_string()
        }
        Some(run_event::Payload::ModelFallback(f)) => json!({
            "type":"model_fallback","from": f.from_profile, "to": f.to_profile, "reason": f.reason,
            "from_model": f.from_model, "to_model": f.to_model
        })
        .to_string(),
        Some(run_event::Payload::McpConnectorExcluded(m)) => json!({
            "type":"mcp_connector_excluded","server": m.server, "tool": m.tool_name,
            "reason": m.reason, "tools_removed": m.tools_removed
        })
        .to_string(),
        Some(run_event::Payload::Error(e)) => {
            json!({"type":"error","code": e.code, "message": e.message}).to_string()
        }
        Some(run_event::Payload::ApprovalRequested(a)) => json!({
            "type":"approval_requested","call_id": a.call_id, "tool": a.tool_name,
            "args": a.arguments_json, "reason": a.reason, "preview": a.preview,
            // 这三个字段曾漏投影：`source` 决定审批卡片的归因文案，`risk` 决定红黄提示，
            // `timeout_secs` 决定倒计时——丢一个，UI 那张卡就是残缺的。
            "source": a.source, "risk": a.risk, "timeout_secs": a.timeout_secs
        })
        .to_string(),
        Some(run_event::Payload::FilesChanged(f)) => json!({
            "type":"files_changed","checkpoint_id": f.checkpoint_id, "summary": f.is_summary,
            "files": f.files.iter().map(|c| json!({
                "path": c.path, "kind": c.kind, "add": c.added_lines, "del": c.removed_lines,
                "prev": c.previous_path
            })).collect::<Vec<_>>()
        })
        .to_string(),
        Some(run_event::Payload::ContextCompacted(c)) => json!({
            "type":"context_compacted","before": c.before_tokens, "after": c.after_tokens,
            "msgs_before": c.messages_before, "msgs_after": c.messages_after, "by_model": c.summarized_by_model,
            "pruned_chars": c.pruned_chars, "collapsed_reads": c.collapsed_reads,
            "cache_aware": c.cache_aware_summary, "compaction_id": c.compaction_id,
            "stripped_images": c.stripped_images, "downsampled_images": c.downsampled_images,
            "omitted_image_paths": c.omitted_image_paths
        })
        .to_string(),
        Some(run_event::Payload::MemoryWritten(m)) => json!({
            "type":"memory_written","action": m.action, "outcome": m.outcome,
            "note": m.note, "entry_id": m.entry_id, "reason": m.reason
        })
        .to_string(),
        Some(run_event::Payload::ContextBreakdown(b)) => json!({
            "type":"context_breakdown",
            "pressure": b.request_pressure_tokens,
            "static": b.static_prefix_tokens,
            "dynamic": b.dynamic_context_tokens,
            "history": b.history_tokens,
            "max_context": b.max_context_tokens,
            "ratio": b.pressure_ratio,
            "from_provider": b.estimated_from_provider,
            "actions": b.recent_actions,
        })
        .to_string(),
        Some(run_event::Payload::ToolResultPruned(p)) => json!({
            "type":"tool_result_pruned",
            "call_id": p.call_id,
            "chars_before": p.chars_before,
            "chars_after": p.chars_after,
            "original_hash": p.original_hash,
        })
        .to_string(),
        Some(run_event::Payload::CheckpointRestored(r)) => json!({
            "type":"checkpoint_restored","checkpoint_id": r.checkpoint_id, "undo_checkpoint_id": r.undo_checkpoint_id,
            "restored": r.restored, "deleted": r.deleted, "skipped": r.skipped, "failed": r.failed
        })
        .to_string(),
        Some(run_event::Payload::SubagentStarted(s)) => json!({
            "type":"subagent_started","child_run_id": s.child_run_id, "task": s.task, "kind": s.kind
        })
        .to_string(),
        Some(run_event::Payload::SubagentFinished(s)) => json!({
            "type":"subagent_finished","child_run_id": s.child_run_id, "status": s.status, "summary_len": s.summary_len
        })
        .to_string(),
        Some(run_event::Payload::PlanProposed(p)) => json!({
            "type":"plan_proposed","call_id": p.call_id, "plan": p.plan_markdown, "plan_path": p.plan_path
        })
        .to_string(),
        Some(run_event::Payload::TodosUpdated(t)) => json!({
            "type":"todos_updated",
            "todos": t.todos.iter().map(|i| json!({"id": i.id, "content": i.content, "status": i.status})).collect::<Vec<_>>()
        })
        .to_string(),
        Some(run_event::Payload::PlanResolved(p)) => json!({
            "type":"plan_resolved","approved": p.approved, "continuation_run_id": p.continuation_run_id, "edited": p.edited
        })
        .to_string(),
        Some(run_event::Payload::QueryRefined(q)) => json!({
            "type":"query_refined",
            "search_queries": q.search_queries,
            "intent": q.intent,
            "by_model": q.by_model,
        })
        .to_string(),
        Some(run_event::Payload::IntentRouted(r)) => json!({
            "type":"intent_routed",
            "requested_surface": r.requested_surface,
            "effective_surface": r.effective_surface,
            "intent": r.intent,
            "tier": r.tier,
            "reasons": r.reasons,
            "suppress_repo_tools": r.suppress_repo_tools,
        })
        .to_string(),
        Some(run_event::Payload::QueryClarificationRequested(q)) => json!({
            "type":"query_clarification_requested",
            "question": q.question,
        })
        .to_string(),
        Some(run_event::Payload::ModeSwitchRequested(m)) => json!({
            "type":"mode_switch_requested",
            "call_id": m.call_id,
            "target_mode": m.target_mode,
            "reason": m.reason,
        })
        .to_string(),
        Some(run_event::Payload::ModeSwitchResolved(m)) => json!({
            "type":"mode_switch_resolved",
            "approved": m.approved,
            "target_mode": m.target_mode,
            "continuation_run_id": m.continuation_run_id,
        })
        .to_string(),
        Some(run_event::Payload::QuestionsProposed(q)) => json!({
            "type":"questions_proposed",
            "call_id": q.call_id,
            "prompt": q.prompt,
            "options": q.options.iter().map(|o| json!({"id": o.id, "label": o.label})).collect::<Vec<_>>(),
            "allow_custom": q.allow_custom,
            "custom_option_id": q.custom_option_id,
            "multi_select": q.multi_select,
            "steps": q.steps.iter().map(|s| json!({
                "prompt": s.prompt,
                "options": s.options.iter().map(|o| json!({"id": o.id, "label": o.label})).collect::<Vec<_>>(),
                "allow_custom": s.allow_custom,
                "custom_option_id": s.custom_option_id,
                "multi_select": s.multi_select,
            })).collect::<Vec<_>>(),
        })
        .to_string(),
        Some(run_event::Payload::QuestionsResolved(q)) => json!({
            "type":"questions_resolved",
            "call_id": q.call_id,
            "skipped": q.skipped,
            "answer": q.answer,
        })
        .to_string(),
        Some(run_event::Payload::BudgetLimitReached(b)) => json!({
            "type":"budget_limit_reached",
            "tool_calls_used": b.tool_calls_used,
            "max_tool_calls": b.max_tool_calls,
            "limit_kind": b.limit_kind,
        })
        .to_string(),
        Some(run_event::Payload::MediaAttached(m)) => json!({
            "type":"media_attached",
            "path": m.path,
            "mime_type": m.mime_type,
            "source": m.source,
            "bytes": m.bytes,
        })
        .to_string(),
        Some(run_event::Payload::MediaRejected(m)) => json!({
            "type":"media_rejected",
            "path": m.path,
            "reason": m.reason,
        })
        .to_string(),
        // 推理段结束标记：客户端只当尾标记用，不渲染行。replay 必须能还原，否则
        // 重开会话时该事件变成 unknown 卡片（或直接消失）——见 json_payload_to_proto。
        Some(run_event::Payload::ReasoningFinished(r)) => json!({
            "type":"reasoning_finished",
            "reason": r.reason,
            "bytes": r.reasoning_bytes,
        })
        .to_string(),
        None => "{}".into(),
    }
}

/// 从工具参数里取模型写的动作短语（见 `laji_tools::ToolRegistry::definitions` 注入的
/// `intent`）。不做 schema 校验：不是字符串、空串、过长一律当作没写。
pub(crate) fn tool_intent(arguments_json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(arguments_json).ok()?;
    let raw = value.get("intent")?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(raw.len().min(120));
    for ch in raw.chars().take(80) {
        if ch.is_control() {
            continue;
        }
        out.push(ch);
    }
    Some(out)
}

pub fn payload_json_bytes(payload: &run_event::Payload) -> usize {
    let event = ProtoRunEvent {
        run_id: String::new(),
        event_seq: 0,
        timestamp_ms: 0,
        payload: Some(payload.clone()),
    };
    proto_payload_to_json(&event).len()
}

pub fn stored_to_proto(run_id: &str, stored: &StoredRunEvent) -> ProtoRunEvent {
    stored_to_proto_with_limits(run_id, stored, StreamLimits::default_limits())
}

pub fn stored_to_proto_with_limits(
    run_id: &str,
    stored: &StoredRunEvent,
    limits: StreamLimits,
) -> ProtoRunEvent {
    let payload_json =
        crate::stream_guard::sanitize_stored_payload_json(&stored.payload_json, &limits);
    let mut event = ProtoRunEvent {
        run_id: run_id.to_string(),
        event_seq: stored.event_seq,
        timestamp_ms: stored.timestamp_ms,
        payload: json_payload_to_proto(&payload_json),
    };
    crate::stream_guard::prepare_proto_run_event(&mut event, &limits);
    crate::stream_guard::clamp_proto_run_event_for_send(&mut event, &limits);
    event
}

pub(crate) fn json_payload_to_proto(json: &str) -> Option<run_event::Payload> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    let u = |k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0) as u32;
    match v.get("type")?.as_str()? {
        "status" => Some(run_event::Payload::StatusChanged(RunStatusChanged {
            status: v.get("status")?.as_i64()? as i32,
        })),
        "assistant_delta" => Some(run_event::Payload::AssistantDelta(AssistantDelta {
            text_delta: s("text")?,
            kind: v
                .get("kind")
                .and_then(|x| x.as_i64())
                .map(|k| k as i32)
                .unwrap_or(DeltaKind::Text as i32),
        })),
        "tool_started" => Some(run_event::Payload::ToolStarted(ToolCallStarted {
            call_id: s("call_id")?,
            tool_name: s("tool")?,
            arguments_json: s("args")?,
            preview: s("preview").unwrap_or_default(),
            intent: s("intent").unwrap_or_default(),
        })),
        "tool_finished" => Some(run_event::Payload::ToolFinished(ToolCallFinished {
            call_id: s("call_id")?,
            ok: v.get("ok")?.as_bool()?,
            output: s("output")?,
            output_bytes: u("bytes"),
            duration_ms: u("ms"),
            side_evidence: None,
        })),
        "tool_output_delta" => Some(run_event::Payload::ToolOutputDelta(ToolOutputDelta {
            call_id: s("call_id")?,
            text_delta: s("text")?,
        })),
        "tool_progress" => Some(run_event::Payload::ToolProgress(ToolCallProgress {
            call_id: s("call_id")?,
            phase: s("phase").unwrap_or_default(),
            detail: s("detail").unwrap_or_default(),
            done: u("done"),
            total: u("total"),
        })),
        "metrics" => Some(run_event::Payload::Metrics(RunMetrics {
            input_tokens: u("input"),
            output_tokens: u("output"),
            tool_calls: u("tools"),
            wall_ms: u("wall_ms"),
            cost_usd_micros: v.get("cost_micros").and_then(|x| x.as_u64()).unwrap_or(0),
            cache_read_tokens: u("cache_read"),
            cached: v.get("cached").and_then(|x| x.as_bool()).unwrap_or(false),
            profile: s("profile").unwrap_or_default(),
            model_calls: u("model_calls"),
        })),
        "model_fallback" => Some(run_event::Payload::ModelFallback(ModelFallback {
            from_profile: s("from").unwrap_or_default(),
            to_profile: s("to").unwrap_or_default(),
            reason: s("reason").unwrap_or_default(),
            from_model: s("from_model").unwrap_or_default(),
            to_model: s("to_model").unwrap_or_default(),
        })),
        "mcp_connector_excluded" => Some(run_event::Payload::McpConnectorExcluded(
            McpConnectorExcluded {
                server: s("server")?,
                tool_name: s("tool")?,
                reason: s("reason").unwrap_or_default(),
                tools_removed: u("tools_removed"),
            },
        )),
        "error" => Some(run_event::Payload::Error(RunError {
            code: s("code")?,
            message: s("message")?,
        })),
        "approval_requested" => Some(run_event::Payload::ApprovalRequested(
            ToolApprovalRequested {
                call_id: s("call_id")?,
                tool_name: s("tool")?,
                arguments_json: s("args")?,
                reason: s("reason").unwrap_or_default(),
                preview: s("preview").unwrap_or_default(),
                source: s("source").unwrap_or_default(),
                risk: s("risk").unwrap_or_default(),
                timeout_secs: u("timeout_secs"),
            },
        )),
        "files_changed" => Some(run_event::Payload::FilesChanged(FilesChanged {
            checkpoint_id: s("checkpoint_id").unwrap_or_default(),
            is_summary: v.get("summary").and_then(|x| x.as_bool()).unwrap_or(false),
            files: v
                .get("files")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| {
                            let g = |k: &str| c.get(k).and_then(|x| x.as_str()).map(str::to_string);
                            Some(FileChange {
                                path: g("path")?,
                                kind: c.get("kind")?.as_i64()? as i32,
                                added_lines: c.get("add").and_then(|x| x.as_u64()).unwrap_or(0)
                                    as u32,
                                removed_lines: c.get("del").and_then(|x| x.as_u64()).unwrap_or(0)
                                    as u32,
                                previous_path: g("prev").unwrap_or_default(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })),
        "context_compacted" => Some(run_event::Payload::ContextCompacted(ContextCompacted {
            before_tokens: u("before"),
            after_tokens: u("after"),
            messages_before: u("msgs_before"),
            messages_after: u("msgs_after"),
            summarized_by_model: v.get("by_model").and_then(|x| x.as_bool()).unwrap_or(false),
            pruned_chars: u("pruned_chars"),
            collapsed_reads: u("collapsed_reads"),
            cache_aware_summary: v
                .get("cache_aware")
                .and_then(|x| x.as_bool())
                .unwrap_or(false),
            compaction_id: s("compaction_id").unwrap_or_default(),
            stripped_images: u("stripped_images"),
            downsampled_images: u("downsampled_images"),
            omitted_image_paths: v
                .get("omitted_image_paths")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|i| i.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        })),
        "memory_written" => Some(run_event::Payload::MemoryWritten(MemoryWritten {
            action: s("action").unwrap_or_default(),
            outcome: s("outcome").unwrap_or_default(),
            note: s("note").unwrap_or_default(),
            entry_id: s("entry_id").unwrap_or_default(),
            reason: s("reason").unwrap_or_default(),
        })),
        "context_breakdown" => Some(run_event::Payload::ContextBreakdown(ContextBreakdown {
            request_pressure_tokens: u("pressure"),
            static_prefix_tokens: u("static"),
            dynamic_context_tokens: u("dynamic"),
            history_tokens: u("history"),
            max_context_tokens: u("max_context"),
            pressure_ratio: v.get("ratio").and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
            estimated_from_provider: v
                .get("from_provider")
                .and_then(|x| x.as_bool())
                .unwrap_or(false),
            recent_actions: v
                .get("actions")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        })),
        "tool_result_pruned" => Some(run_event::Payload::ToolResultPruned(ToolResultPruned {
            call_id: s("call_id")?,
            chars_before: u("chars_before"),
            chars_after: u("chars_after"),
            original_hash: s("original_hash").unwrap_or_default(),
        })),
        "checkpoint_restored" => Some(run_event::Payload::CheckpointRestored(CheckpointRestored {
            checkpoint_id: s("checkpoint_id")?,
            undo_checkpoint_id: s("undo_checkpoint_id").unwrap_or_default(),
            restored: u("restored"),
            deleted: u("deleted"),
            skipped: u("skipped"),
            failed: u("failed"),
        })),
        "subagent_started" => Some(run_event::Payload::SubagentStarted(SubagentStarted {
            child_run_id: s("child_run_id")?,
            task: s("task").unwrap_or_default(),
            kind: s("kind").unwrap_or_default(),
        })),
        "subagent_finished" => Some(run_event::Payload::SubagentFinished(SubagentFinished {
            child_run_id: s("child_run_id")?,
            status: v.get("status").and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            summary_len: u("summary_len"),
        })),
        "plan_proposed" => Some(run_event::Payload::PlanProposed(PlanProposed {
            call_id: s("call_id").unwrap_or_default(),
            plan_markdown: s("plan").unwrap_or_default(),
            plan_path: s("plan_path").unwrap_or_default(),
        })),
        "todos_updated" => Some(run_event::Payload::TodosUpdated(TodosUpdated {
            todos: v
                .get("todos")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            Some(TodoItem {
                                id: t.get("id")?.as_str()?.to_string(),
                                content: t.get("content")?.as_str()?.to_string(),
                                status: t.get("status")?.as_i64()? as i32,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })),
        "plan_resolved" => Some(run_event::Payload::PlanResolved(PlanResolved {
            approved: v.get("approved").and_then(|x| x.as_bool()).unwrap_or(false),
            continuation_run_id: s("continuation_run_id").unwrap_or_default(),
            edited: v.get("edited").and_then(|x| x.as_bool()).unwrap_or(false),
        })),
        "query_refined" => Some(run_event::Payload::QueryRefined(QueryRefined {
            search_queries: v
                .get("search_queries")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            intent: s("intent").unwrap_or_default(),
            by_model: v.get("by_model").and_then(|x| x.as_bool()).unwrap_or(false),
        })),
        "intent_routed" => Some(run_event::Payload::IntentRouted(IntentRouted {
            requested_surface: s("requested_surface").unwrap_or_default(),
            effective_surface: s("effective_surface").unwrap_or_default(),
            intent: s("intent").unwrap_or_default(),
            tier: v.get("tier").and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            reasons: v
                .get("reasons")
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            suppress_repo_tools: v
                .get("suppress_repo_tools")
                .and_then(|x| x.as_bool())
                .unwrap_or(false),
        })),
        "query_clarification_requested" => Some(run_event::Payload::QueryClarificationRequested(
            QueryClarificationRequested {
                question: s("question").unwrap_or_default(),
            },
        )),
        "mode_switch_requested" => Some(run_event::Payload::ModeSwitchRequested(
            ModeSwitchRequested {
                call_id: s("call_id").unwrap_or_default(),
                target_mode: s("target_mode").unwrap_or_default(),
                reason: s("reason").unwrap_or_default(),
            },
        )),
        "mode_switch_resolved" => {
            Some(run_event::Payload::ModeSwitchResolved(ModeSwitchResolved {
                approved: v.get("approved").and_then(|x| x.as_bool()).unwrap_or(false),
                target_mode: s("target_mode").unwrap_or_default(),
                continuation_run_id: s("continuation_run_id").unwrap_or_default(),
            }))
        }
        "questions_proposed" => {
            let map_options = |arr: &[serde_json::Value]| {
                arr.iter()
                    .filter_map(|o| {
                        Some(QuestionsOption {
                            id: o.get("id")?.as_str()?.to_string(),
                            label: o.get("label")?.as_str()?.to_string(),
                        })
                    })
                    .collect::<Vec<_>>()
            };
            Some(run_event::Payload::QuestionsProposed(QuestionsProposed {
                call_id: s("call_id").unwrap_or_default(),
                prompt: s("prompt").unwrap_or_default(),
                options: v
                    .get("options")
                    .and_then(|x| x.as_array())
                    .map(|arr| map_options(arr))
                    .unwrap_or_default(),
                allow_custom: v
                    .get("allow_custom")
                    .and_then(|x| x.as_bool())
                    .unwrap_or(true),
                custom_option_id: s("custom_option_id").unwrap_or_else(|| "other".into()),
                multi_select: v
                    .get("multi_select")
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false),
                steps: v
                    .get("steps")
                    .and_then(|x| x.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|step| {
                                Some(laji_protocol::v1::QuestionStep {
                                    prompt: step.get("prompt")?.as_str()?.to_string(),
                                    options: step
                                        .get("options")
                                        .and_then(|x| x.as_array())
                                        .map(|opts| map_options(opts))
                                        .unwrap_or_default(),
                                    allow_custom: step
                                        .get("allow_custom")
                                        .and_then(|x| x.as_bool())
                                        .unwrap_or(true),
                                    custom_option_id: step
                                        .get("custom_option_id")
                                        .and_then(|x| x.as_str())
                                        .unwrap_or("other")
                                        .to_string(),
                                    multi_select: step
                                        .get("multi_select")
                                        .and_then(|x| x.as_bool())
                                        .unwrap_or(false),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            }))
        }
        "questions_resolved" => Some(run_event::Payload::QuestionsResolved(QuestionsResolved {
            call_id: s("call_id").unwrap_or_default(),
            skipped: v.get("skipped").and_then(|x| x.as_bool()).unwrap_or(false),
            answer: s("answer").unwrap_or_default(),
        })),
        "budget_limit_reached" => Some(run_event::Payload::BudgetLimitReached(
            laji_protocol::v1::BudgetLimitReached {
                tool_calls_used: u("tool_calls_used"),
                max_tool_calls: u("max_tool_calls"),
                limit_kind: v.get("limit_kind").and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            },
        )),
        "media_attached" => Some(run_event::Payload::MediaAttached(MediaAttached {
            path: s("path").unwrap_or_default(),
            mime_type: s("mime_type").unwrap_or_default(),
            source: s("source").unwrap_or_default(),
            bytes: u("bytes"),
        })),
        "media_rejected" => Some(run_event::Payload::MediaRejected(MediaRejected {
            path: s("path").unwrap_or_default(),
            reason: s("reason").unwrap_or_default(),
        })),
        "reasoning_finished" => Some(run_event::Payload::ReasoningFinished(ReasoningFinished {
            reason: s("reason").unwrap_or_default(),
            reasoning_bytes: u("bytes"),
        })),
        _ => None,
    }
}

/// 协作式取消：Loop 在每轮与每次审批等待中检查。
#[derive(Clone, Default)]
pub struct CancelRegistry {
    inner: Arc<RwLock<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
}

impl CancelRegistry {
    pub async fn register(&self, run_id: &str) -> tokio::sync::watch::Receiver<bool> {
        let (tx, rx) = tokio::sync::watch::channel(false);
        self.inner.write().await.insert(run_id.to_string(), tx);
        rx
    }

    /// 返回是否命中正在运行的 Run。
    pub async fn cancel(&self, run_id: &str) -> bool {
        match self.inner.read().await.get(run_id) {
            Some(tx) => tx.send(true).is_ok(),
            None => false,
        }
    }

    pub async fn is_cancelled(&self, run_id: &str) -> bool {
        self.inner
            .read()
            .await
            .get(run_id)
            .map(|tx| *tx.borrow())
            .unwrap_or(false)
    }

    /// 取得一个 watch receiver 用于 `select!` 等待取消信号；未登记返回 None。
    pub async fn watch(&self, run_id: &str) -> Option<tokio::sync::watch::Receiver<bool>> {
        self.inner.read().await.get(run_id).map(|tx| tx.subscribe())
    }

    pub async fn remove(&self, run_id: &str) {
        self.inner.write().await.remove(run_id);
    }
}

/// 协作式挂起：Loop 在每 turn 开头等待 `resume`；与 [`CancelRegistry`] 独立。
#[derive(Clone, Default)]
pub struct SuspendRegistry {
    inner: Arc<RwLock<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
}

impl SuspendRegistry {
    pub async fn register(&self, run_id: &str) -> tokio::sync::watch::Receiver<bool> {
        let (tx, rx) = tokio::sync::watch::channel(false);
        self.inner.write().await.insert(run_id.to_string(), tx);
        rx
    }

    pub async fn suspend(&self, run_id: &str) -> bool {
        match self.inner.read().await.get(run_id) {
            Some(tx) => tx.send(true).is_ok(),
            None => false,
        }
    }

    pub async fn resume(&self, run_id: &str) -> bool {
        match self.inner.read().await.get(run_id) {
            Some(tx) => tx.send(false).is_ok(),
            None => false,
        }
    }

    pub async fn is_suspended(&self, run_id: &str) -> bool {
        self.inner
            .read()
            .await
            .get(run_id)
            .map(|tx| *tx.borrow())
            .unwrap_or(false)
    }

    pub async fn watch(&self, run_id: &str) -> Option<tokio::sync::watch::Receiver<bool>> {
        self.inner.read().await.get(run_id).map(|tx| tx.subscribe())
    }

    pub async fn remove(&self, run_id: &str) {
        self.inner.write().await.remove(run_id);
    }
}

/// 工具级中断（`CancelTool`）：按 Run 广播 `Some(ToolInterrupt)`，由长跑工具经
/// [`RunContext::wait_tool_interrupt`](laji_core::RunContext::wait_tool_interrupt)
/// 过滤出属于自己的 `call_id`。
///
/// 与 [`CancelRegistry`] 的区别：这里只结束**一次调用**，Run 继续执行；因此通道的值是
/// 「最近一次中断」而不是单调的取消位，Run 结束时用 [`close`](Self::close) 清理。
#[derive(Clone, Default)]
pub struct ToolCancelRegistry {
    inner: Arc<RwLock<HashMap<String, tokio::sync::watch::Sender<Option<ToolInterrupt>>>>>,
}

impl ToolCancelRegistry {
    /// 为 Run 建立通道并返回注入 `RunContext` 的接收端。重复登记会替换旧发送端
    /// （旧 Loop 已结束时才可能发生），旧接收端随之在 `changed()` 上收到 Err。
    pub async fn register(
        &self,
        run_id: &str,
    ) -> tokio::sync::watch::Receiver<Option<ToolInterrupt>> {
        let (tx, rx) = tokio::sync::watch::channel(None);
        self.inner.write().await.insert(run_id.to_string(), tx);
        rx
    }

    /// 返回是否命中一个仍在执行的 Run。`call_id` 是否真的在跑由工具侧过滤，
    /// 这里不做存在性校验：调用与中断天然存在竞态，工具已结束时信号被忽略即可。
    pub async fn cancel_tool(&self, run_id: &str, call_id: &str, kind: ToolInterruptKind) -> bool {
        match self.inner.read().await.get(run_id) {
            Some(tx) => tx
                .send(Some(ToolInterrupt {
                    call_id: call_id.to_string(),
                    kind,
                }))
                .is_ok(),
            None => false,
        }
    }

    pub async fn close(&self, run_id: &str) {
        self.inner.write().await.remove(run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_intent_reads_the_phrase_the_model_wrote() {
        assert_eq!(
            tool_intent(r#"{"path":"a.ts","intent":"  定位渲染循环 "}"#).as_deref(),
            Some("定位渲染循环")
        );
    }

    #[test]
    fn tool_intent_ignores_missing_empty_and_non_string() {
        assert_eq!(tool_intent(r#"{"path":"a.ts"}"#), None);
        assert_eq!(tool_intent(r#"{"intent":"   "}"#), None);
        assert_eq!(tool_intent(r#"{"intent":42}"#), None);
        assert_eq!(tool_intent("not json"), None);
    }

    #[test]
    fn tool_intent_clamps_newlines_and_length() {
        let long = " 跑测试\n第二行".to_string();
        let got = tool_intent(&json!({ "intent": long }).to_string()).unwrap();
        assert!(!got.contains('\n'));
        let huge = tool_intent(&json!({ "intent": "甲".repeat(200) }).to_string()).unwrap();
        assert_eq!(huge.chars().count(), 80);
    }

    #[test]
    fn approval_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 7,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ApprovalRequested(
                ToolApprovalRequested {
                    call_id: "c".into(),
                    tool_name: "builtin:run_terminal".into(),
                    arguments_json: "{\"command\":\"ls\"}".into(),
                    reason: "not in allow list".into(),
                    preview: "--- a/x\n+++ b/x\n".into(),
                    source: "policy:approval".into(),
                    risk: "".into(),
                    timeout_secs: 480,
                },
            )),
        };
        let json = proto_payload_to_json(&ev);
        let back = json_payload_to_proto(&json).unwrap();
        match back {
            run_event::Payload::ApprovalRequested(a) => {
                assert_eq!(a.call_id, "c");
                assert_eq!(a.reason, "not in allow list");
                assert_eq!(a.preview, "--- a/x\n+++ b/x\n");
                assert_eq!(a.source, "policy:approval");
                assert_eq!(a.timeout_secs, 480);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn memory_written_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 7,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::MemoryWritten(MemoryWritten {
                action: "write".into(),
                outcome: "appended".into(),
                note: "验证产物一律写 .laji/scratch/".into(),
                entry_id: "12".into(),
                reason: String::new(),
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"memory_written\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::MemoryWritten(m) => {
                assert_eq!(m.action, "write");
                assert_eq!(m.outcome, "appended");
                assert_eq!(m.note, "验证产物一律写 .laji/scratch/");
                assert_eq!(m.entry_id, "12");
                assert_eq!(m.reason, "");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn context_compacted_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 3,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ContextCompacted(ContextCompacted {
                before_tokens: 90_000,
                after_tokens: 12_000,
                messages_before: 140,
                messages_after: 14,
                summarized_by_model: true,
                pruned_chars: 500,
                collapsed_reads: 2,
                cache_aware_summary: true,
                compaction_id: "id-1".into(),
                stripped_images: 2,
                downsampled_images: 1,
                omitted_image_paths: vec![".laji/media/assets/aa.png".into()],
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"context_compacted\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::ContextCompacted(c) => {
                assert_eq!(c.before_tokens, 90_000);
                assert_eq!(c.after_tokens, 12_000);
                assert_eq!(c.messages_before, 140);
                assert_eq!(c.messages_after, 14);
                assert!(c.summarized_by_model);
                assert_eq!(c.pruned_chars, 500);
                assert_eq!(c.collapsed_reads, 2);
                assert!(c.cache_aware_summary);
                assert_eq!(c.compaction_id, "id-1");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn context_breakdown_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 4,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ContextBreakdown(ContextBreakdown {
                request_pressure_tokens: 42_000,
                static_prefix_tokens: 8_000,
                dynamic_context_tokens: 3_000,
                history_tokens: 31_000,
                max_context_tokens: 128_000,
                pressure_ratio: 0.328125,
                estimated_from_provider: true,
                recent_actions: vec!["pruned:1200chars".into()],
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"context_breakdown\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::ContextBreakdown(b) => {
                assert_eq!(b.request_pressure_tokens, 42_000);
                assert_eq!(b.static_prefix_tokens, 8_000);
                assert!((b.pressure_ratio - 0.328125).abs() < 0.0001);
                assert!(b.estimated_from_provider);
                assert_eq!(b.recent_actions, vec!["pruned:1200chars"]);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn query_refined_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 5,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::QueryRefined(QueryRefined {
                search_queries: vec!["login".into(), "export".into()],
                intent: "implement".into(),
                by_model: true,
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"query_refined\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::QueryRefined(q) => {
                assert_eq!(q.search_queries, vec!["login", "export"]);
                assert_eq!(q.intent, "implement");
                assert!(q.by_model);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn intent_routed_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 6,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::IntentRouted(IntentRouted {
                requested_surface: "code".into(),
                effective_surface: "chat".into(),
                intent: "general".into(),
                tier: 2,
                reasons: vec![
                    "rule_arithmetic".into(),
                    "auto_route_to_chat_surface".into(),
                ],
                suppress_repo_tools: true,
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"intent_routed\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::IntentRouted(r) => {
                assert_eq!(r.effective_surface, "chat");
                assert_eq!(r.intent, "general");
                assert!(r.suppress_repo_tools);
                assert_eq!(r.reasons.len(), 2);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn query_clarification_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 6,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::QueryClarificationRequested(
                QueryClarificationRequested {
                    question: "Which file should I change?".into(),
                },
            )),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"query_clarification_requested\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::QueryClarificationRequested(q) => {
                assert_eq!(q.question, "Which file should I change?");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn assistant_delta_kind_is_omitted_for_text_and_kept_for_reasoning() {
        let text = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::AssistantDelta(AssistantDelta {
                text_delta: "hi".into(),
                kind: DeltaKind::Text as i32,
            })),
        };
        let json = proto_payload_to_json(&text);
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["text"], "hi");
        assert!(
            v.get("kind").is_none(),
            "TEXT must not add a kind field: {json}"
        );
        // 旧 daemon 写入的记录没有 kind：解码为 TEXT。
        match json_payload_to_proto(r#"{"type":"assistant_delta","text":"old"}"#).unwrap() {
            run_event::Payload::AssistantDelta(d) => assert_eq!(d.kind, DeltaKind::Text as i32),
            other => panic!("unexpected {other:?}"),
        }
        let reasoning = ProtoRunEvent {
            payload: Some(run_event::Payload::AssistantDelta(AssistantDelta {
                text_delta: "let me think".into(),
                kind: DeltaKind::Reasoning as i32,
            })),
            ..text
        };
        let json = proto_payload_to_json(&reasoning);
        assert!(json.contains("\"kind\":1"), "{json}");
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::AssistantDelta(d) => {
                assert_eq!(d.kind, DeltaKind::Reasoning as i32);
                assert_eq!(d.text_delta, "let me think");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// 推理段收口标记必须能在事件日志里往返：客户端靠它把活动流尾位从 Think 行挪开。
    /// 只写不读会让重放丢事件（旧 daemon 记录解码为 None），所以两向都要覆盖。
    #[test]
    fn reasoning_finished_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 11,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ReasoningFinished(ReasoningFinished {
                reason: "tool_call".into(),
                reasoning_bytes: 412,
            })),
        };
        let json = proto_payload_to_json(&ev);
        assert!(json.contains("\"reasoning_finished\""), "{json}");
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::ReasoningFinished(r) => {
                assert_eq!(r.reason, "tool_call");
                assert_eq!(r.reasoning_bytes, 412);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn checkpoint_restored_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 9,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::CheckpointRestored(CheckpointRestored {
                checkpoint_id: "cp".into(),
                undo_checkpoint_id: "undo".into(),
                restored: 2,
                deleted: 1,
                skipped: 0,
                failed: 3,
            })),
        };
        match json_payload_to_proto(&proto_payload_to_json(&ev)).unwrap() {
            run_event::Payload::CheckpointRestored(r) => {
                assert_eq!(r.checkpoint_id, "cp");
                assert_eq!(r.undo_checkpoint_id, "undo");
                assert_eq!((r.restored, r.deleted, r.skipped, r.failed), (2, 1, 0, 3));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn agent_capability_events_roundtrip_through_json() {
        let mk = |payload| ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload: Some(payload),
        };
        let rt = |p| json_payload_to_proto(&proto_payload_to_json(&mk(p))).unwrap();

        match rt(run_event::Payload::SubagentStarted(SubagentStarted {
            child_run_id: "child".into(),
            task: "find callers".into(),
            kind: "explore".into(),
        })) {
            run_event::Payload::SubagentStarted(s) => {
                assert_eq!(
                    (s.child_run_id.as_str(), s.task.as_str(), s.kind.as_str()),
                    ("child", "find callers", "explore")
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        match rt(run_event::Payload::SubagentFinished(SubagentFinished {
            child_run_id: "child".into(),
            status: ProtoRunStatus::Completed as i32,
            summary_len: 42,
        })) {
            run_event::Payload::SubagentFinished(s) => {
                assert_eq!(s.status, ProtoRunStatus::Completed as i32);
                assert_eq!(s.summary_len, 42);
            }
            other => panic!("unexpected {other:?}"),
        }
        match rt(run_event::Payload::PlanProposed(PlanProposed {
            call_id: "plan".into(),
            plan_markdown: "## Plan\n1. a".into(),
            plan_path: ".laji/plans/20260101-plan.plan.md".into(),
        })) {
            run_event::Payload::PlanProposed(p) => {
                assert_eq!(p.call_id, "plan");
                assert_eq!(p.plan_markdown, "## Plan\n1. a");
                assert_eq!(p.plan_path, ".laji/plans/20260101-plan.plan.md");
            }
            other => panic!("unexpected {other:?}"),
        }
        match rt(run_event::Payload::TodosUpdated(TodosUpdated {
            todos: vec![TodoItem {
                id: "1".into(),
                content: "edit".into(),
                status: laji_protocol::v1::TodoStatus::InProgress as i32,
            }],
        })) {
            run_event::Payload::TodosUpdated(t) => {
                assert_eq!(t.todos.len(), 1);
                assert_eq!(
                    t.todos[0].status,
                    laji_protocol::v1::TodoStatus::InProgress as i32
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        match rt(run_event::Payload::PlanResolved(PlanResolved {
            approved: true,
            continuation_run_id: "next".into(),
            edited: true,
        })) {
            run_event::Payload::PlanResolved(p) => {
                assert!(p.approved && p.edited);
                assert_eq!(p.continuation_run_id, "next");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn metrics_gateway_fields_are_optional_and_model_fallback_roundtrips() {
        let mk = |payload| ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload: Some(payload),
        };
        let plain = proto_payload_to_json(&mk(run_event::Payload::Metrics(RunMetrics {
            input_tokens: 20,
            output_tokens: 5,
            tool_calls: 1,
            wall_ms: 9,
            ..Default::default()
        })));
        assert_eq!(
            plain, r#"{"input":20,"output":5,"tools":1,"type":"metrics","wall_ms":9}"#,
            "legacy byte layout must not change"
        );
        // 旧 daemon 记录：无新字段 → 0 / false / 空。
        match json_payload_to_proto(&plain).unwrap() {
            run_event::Payload::Metrics(m) => {
                assert_eq!(m.cost_usd_micros, 0);
                assert!(!m.cached && m.profile.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }
        let rich = mk(run_event::Payload::Metrics(RunMetrics {
            input_tokens: 20,
            output_tokens: 5,
            tool_calls: 1,
            wall_ms: 9,
            cost_usd_micros: 1234,
            cache_read_tokens: 7,
            cached: true,
            profile: "main".into(),
            model_calls: 3,
        }));
        match json_payload_to_proto(&proto_payload_to_json(&rich)).unwrap() {
            run_event::Payload::Metrics(m) => {
                assert_eq!(m.cost_usd_micros, 1234);
                assert_eq!(m.cache_read_tokens, 7);
                assert!(m.cached);
                assert_eq!(m.profile, "main");
                assert_eq!(m.model_calls, 3);
            }
            other => panic!("unexpected {other:?}"),
        }
        let fb = mk(run_event::Payload::ModelFallback(ModelFallback {
            from_profile: "main".into(),
            to_profile: "cheap".into(),
            reason: "http 429".into(),
            from_model: "anthropic/claude".into(),
            to_model: "openai_compatible/deepseek-chat".into(),
        }));
        let json = proto_payload_to_json(&fb);
        assert!(json.contains("\"model_fallback\""));
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::ModelFallback(f) => {
                assert_eq!(
                    (f.from_profile.as_str(), f.to_profile.as_str()),
                    ("main", "cheap")
                );
                assert_eq!(f.reason, "http 429");
                assert_eq!(f.to_model, "openai_compatible/deepseek-chat");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn files_changed_event_roundtrips_through_json() {
        let ev = ProtoRunEvent {
            run_id: "r".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::FilesChanged(FilesChanged {
                checkpoint_id: "cp".into(),
                is_summary: true,
                files: vec![FileChange {
                    path: "src/new.rs".into(),
                    kind: laji_protocol::v1::FileChangeKind::Renamed as i32,
                    added_lines: 2,
                    removed_lines: 1,
                    previous_path: "src/old.rs".into(),
                }],
            })),
        };
        let json = proto_payload_to_json(&ev);
        match json_payload_to_proto(&json).unwrap() {
            run_event::Payload::FilesChanged(f) => {
                assert_eq!(f.checkpoint_id, "cp");
                assert!(f.is_summary);
                assert_eq!(f.files.len(), 1);
                assert_eq!(f.files[0].path, "src/new.rs");
                assert_eq!(f.files[0].previous_path, "src/old.rs");
                assert_eq!(f.files[0].added_lines, 2);
                assert_eq!(
                    f.files[0].kind,
                    laji_protocol::v1::FileChangeKind::Renamed as i32
                );
            }
            other => panic!("unexpected {other:?}"),
        }
    }
}
