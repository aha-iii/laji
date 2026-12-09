//! RunEvent emit 前体积守卫与历史回放 sanitizer。

use laji_core::stream_limits::{
    grpc_max_payload_bytes, stream_send_cap_bytes, truncate_middle, StreamLimits,
};
use laji_protocol::v1::run_event;
use laji_protocol::v1::{AssistantDelta, DeltaKind, RunEvent as ProtoRunEvent};
use prost::Message;
use tracing::warn;

use crate::events::{json_payload_to_proto, payload_json_bytes, proto_payload_to_json};

const TRUNCATED_MARKER: &str =
    "\n\n[... event truncated to fit stream frame; narrow the request or use offset/limit ...]\n\n";
/// `FilesChanged` 单帧最多携带的文件条目数；超出部分不进入 StreamRun。
const MAX_FILES_CHANGED_ENTRIES: usize = 500;

/// 按类型截断 payload 内大 string 字段。
pub fn clip_payload(payload: &mut run_event::Payload, limits: &StreamLimits) {
    match payload {
        run_event::Payload::AssistantDelta(d) => {
            d.text_delta = truncate_middle(&d.text_delta, limits.max_string_field_bytes);
        }
        run_event::Payload::ToolOutputDelta(d) => {
            d.text_delta = truncate_middle(&d.text_delta, limits.max_terminal_delta_bytes);
        }
        run_event::Payload::ToolProgress(p) => {
            p.detail = truncate_middle(&p.detail, limits.max_string_field_bytes);
        }
        run_event::Payload::ToolFinished(t) => {
            t.output = truncate_middle(&t.output, limits.max_string_field_bytes);
        }
        run_event::Payload::ApprovalRequested(a) => {
            a.preview = truncate_middle(&a.preview, limits.max_string_field_bytes);
            a.arguments_json = truncate_middle(&a.arguments_json, limits.max_string_field_bytes);
        }
        run_event::Payload::PlanProposed(p) => {
            p.plan_markdown = truncate_middle(&p.plan_markdown, limits.max_string_field_bytes);
        }
        run_event::Payload::ToolStarted(t) => {
            t.arguments_json = truncate_middle(&t.arguments_json, limits.max_string_field_bytes);
            t.preview = truncate_middle(&t.preview, limits.max_string_field_bytes);
        }
        run_event::Payload::SubagentStarted(s) => {
            s.task = truncate_middle(&s.task, limits.max_string_field_bytes);
        }
        run_event::Payload::ModelFallback(f) => {
            f.reason = truncate_middle(&f.reason, limits.max_string_field_bytes);
        }
        run_event::Payload::McpConnectorExcluded(m) => {
            m.reason = truncate_middle(&m.reason, limits.max_string_field_bytes);
        }
        run_event::Payload::Error(e) => {
            e.message = truncate_middle(&e.message, limits.max_string_field_bytes);
        }
        run_event::Payload::FilesChanged(f) => {
            if f.files.len() > MAX_FILES_CHANGED_ENTRIES {
                f.files.truncate(MAX_FILES_CHANGED_ENTRIES);
            }
            for file in &mut f.files {
                file.path = truncate_middle(&file.path, 512);
                file.previous_path = truncate_middle(&file.previous_path, 512);
            }
        }
        run_event::Payload::TodosUpdated(t) => {
            for item in &mut t.todos {
                item.content = truncate_middle(&item.content, limits.max_string_field_bytes);
            }
        }
        run_event::Payload::QueryRefined(q) => {
            q.intent = truncate_middle(&q.intent, limits.max_string_field_bytes);
            for s in &mut q.search_queries {
                *s = truncate_middle(s, 512);
            }
        }
        run_event::Payload::IntentRouted(r) => {
            r.requested_surface = truncate_middle(&r.requested_surface, 32);
            r.effective_surface = truncate_middle(&r.effective_surface, 32);
            r.intent = truncate_middle(&r.intent, limits.max_string_field_bytes);
            for reason in &mut r.reasons {
                *reason = truncate_middle(reason, 128);
            }
        }
        run_event::Payload::QueryClarificationRequested(q) => {
            q.question = truncate_middle(&q.question, limits.max_string_field_bytes);
        }
        run_event::Payload::ContextBreakdown(b) => {
            for action in &mut b.recent_actions {
                *action = truncate_middle(action, 512);
            }
        }
        _ => {}
    }
}

/// emit / 回放前：截断字段并在仍超限时二次压缩最大字段。
pub fn prepare_payload(payload: &mut run_event::Payload, limits: &StreamLimits) {
    clip_payload(payload, limits);
    shrink_to_event_budget(payload, limits, None);
}

/// 高频小 `AssistantDelta` 快速判定：明显远小于任何字段/事件/gRPC 上限时直接放行，
/// 省去每次 token delta 的多次 JSON 序列化与 proto `encoded_len` 计算。
fn is_small_safe_delta(event: &ProtoRunEvent, limits: &StreamLimits) -> bool {
    let Some(run_event::Payload::AssistantDelta(d)) = event.payload.as_ref() else {
        return false;
    };
    let len = d.text_delta.len();
    // JSON 转义最坏膨胀 6 倍（全控制字符），保守要求 len * 6 + 256 仍远低于所有上限。
    let conservative = len.saturating_mul(6).saturating_add(256);
    len <= limits.max_string_field_bytes
        && conservative <= limits.max_event_bytes
        && conservative <= grpc_max_payload_bytes()
        && conservative <= stream_send_cap_bytes()
}

/// 对完整 `RunEvent` 做 emit / StreamRun 发送前守卫（含 protobuf 线长硬顶）。
pub fn prepare_proto_run_event(event: &mut ProtoRunEvent, limits: &StreamLimits) {
    if is_small_safe_delta(event, limits) {
        return;
    }
    if let Some(mut payload) = event.payload.take() {
        clip_payload(&mut payload, limits);
        shrink_to_event_budget(
            &mut payload,
            limits,
            Some((&event.run_id, event.event_seq, event.timestamp_ms)),
        );
        enforce_grpc_wire_limit(
            &mut payload,
            limits,
            &event.run_id,
            event.event_seq,
            event.timestamp_ms,
        );
        event.payload = Some(payload);
    }
}

/// StreamRun 发送前的最后一道硬闸：保证 protobuf 线长低于客户端 gRPC 16MiB 上限。
pub fn clamp_proto_run_event_for_send(event: &mut ProtoRunEvent, limits: &StreamLimits) {
    if is_small_safe_delta(event, limits) {
        return;
    }
    prepare_proto_run_event(event, limits);
    let cap = stream_send_cap_bytes();
    if event.encoded_len() <= cap {
        return;
    }
    for attempt in 0..16 {
        if event.encoded_len() <= cap {
            return;
        }
        if let Some(mut payload) = event.payload.take() {
            strip_payload_aggressively(&mut payload, attempt);
            event.payload = Some(payload);
            prepare_proto_run_event(event, limits);
        } else {
            break;
        }
    }
    if event.encoded_len() > cap {
        warn!(
            run_id = %event.run_id,
            event_seq = event.event_seq,
            encoded_len = event.encoded_len(),
            cap,
            "run event still exceeds stream send cap; replacing with minimal delta"
        );
        event.payload = Some(run_event::Payload::AssistantDelta(AssistantDelta {
            text_delta: TRUNCATED_MARKER.to_string(),
            kind: DeltaKind::Text as i32,
        }));
        prepare_proto_run_event(event, limits);
    }
}

/// 历史 `payload_json` 回放 sanitization（legacy 超大事件）。
pub fn sanitize_stored_payload_json(json: &str, limits: &StreamLimits) -> String {
    let Some(mut payload) = json_payload_to_proto(json) else {
        return truncate_middle(json, limits.max_event_bytes.min(grpc_max_payload_bytes()));
    };
    prepare_payload(&mut payload, limits);
    payload_to_json(&payload)
}

fn shrink_to_event_budget(
    payload: &mut run_event::Payload,
    limits: &StreamLimits,
    wire: Option<(&str, u64, i64)>,
) {
    let budget = limits.max_event_bytes.min(stream_send_cap_bytes());
    for _ in 0..8 {
        let len = match wire {
            Some((run_id, seq, ts)) if !run_id.is_empty() => {
                proto_run_event_encoded_len(run_id, seq, ts, payload)
            }
            _ => payload_json_bytes(payload),
        };
        if len <= budget {
            return;
        }
        if !shrink_largest(payload, limits.max_string_field_bytes / 2) {
            force_minimal_truncation(payload);
            break;
        }
    }
}

fn enforce_grpc_wire_limit(
    payload: &mut run_event::Payload,
    limits: &StreamLimits,
    run_id: &str,
    event_seq: u64,
    timestamp_ms: i64,
) {
    let wire_cap = limits.max_event_bytes.min(stream_send_cap_bytes());
    for attempt in 0..12 {
        let len = if run_id.is_empty() {
            payload_json_bytes(payload)
        } else {
            proto_run_event_encoded_len(run_id, event_seq, timestamp_ms, payload)
        };
        if len <= wire_cap {
            return;
        }
        let target =
            limits.max_string_field_bytes / (2_u32.saturating_pow(attempt).max(1) as usize);
        if !shrink_largest(payload, target.max(512)) {
            force_minimal_truncation(payload);
            break;
        }
    }
    if run_id.is_empty() {
        force_minimal_truncation(payload);
        return;
    }
    let len = proto_run_event_encoded_len(run_id, event_seq, timestamp_ms, payload);
    if len > wire_cap {
        warn!(
            run_id = %run_id,
            event_seq,
            encoded_len = len,
            wire_cap,
            "run event still exceeds wire budget after truncation; stripping payload"
        );
        strip_payload_aggressively(payload, 12);
        if proto_run_event_encoded_len(run_id, event_seq, timestamp_ms, payload) > wire_cap {
            *payload = run_event::Payload::AssistantDelta(AssistantDelta {
                text_delta: TRUNCATED_MARKER.to_string(),
                kind: DeltaKind::Text as i32,
            });
        }
    }
}

fn strip_payload_aggressively(payload: &mut run_event::Payload, attempt: usize) {
    let target = 8192 / (attempt + 1).max(1);
    if shrink_largest(payload, target.max(256)) {
        return;
    }
    force_minimal_truncation(payload);
    if attempt >= 8 {
        *payload = run_event::Payload::AssistantDelta(AssistantDelta {
            text_delta: TRUNCATED_MARKER.to_string(),
            kind: DeltaKind::Text as i32,
        });
    }
}

fn proto_run_event_encoded_len(
    run_id: &str,
    event_seq: u64,
    timestamp_ms: i64,
    payload: &run_event::Payload,
) -> usize {
    ProtoRunEvent {
        run_id: run_id.to_string(),
        event_seq,
        timestamp_ms,
        payload: Some(payload.clone()),
    }
    .encoded_len()
}

fn force_minimal_truncation(payload: &mut run_event::Payload) {
    match payload {
        run_event::Payload::ToolFinished(t) => {
            t.output = TRUNCATED_MARKER.to_string();
            t.output_bytes = t.output.len() as u32;
        }
        run_event::Payload::ToolOutputDelta(d) => {
            d.text_delta = TRUNCATED_MARKER.to_string();
        }
        run_event::Payload::AssistantDelta(d) => {
            d.text_delta = TRUNCATED_MARKER.to_string();
        }
        run_event::Payload::ApprovalRequested(a) => {
            a.preview = TRUNCATED_MARKER.to_string();
            a.arguments_json = truncate_middle(&a.arguments_json, 512);
        }
        run_event::Payload::PlanProposed(p) => {
            p.plan_markdown = TRUNCATED_MARKER.to_string();
        }
        run_event::Payload::ToolStarted(t) => {
            t.arguments_json = truncate_middle(&t.arguments_json, 512);
            t.preview = truncate_middle(&t.preview, 512);
        }
        run_event::Payload::Error(e) => {
            e.message = truncate_middle(&e.message, 512);
        }
        run_event::Payload::FilesChanged(f) => {
            f.files.truncate(1);
        }
        run_event::Payload::TodosUpdated(t) => {
            t.todos.truncate(1);
            for item in &mut t.todos {
                item.content = TRUNCATED_MARKER.to_string();
            }
        }
        run_event::Payload::SubagentStarted(s) => {
            s.task = TRUNCATED_MARKER.to_string();
        }
        run_event::Payload::QueryRefined(q) => {
            q.intent = TRUNCATED_MARKER.to_string();
            q.search_queries.truncate(1);
        }
        run_event::Payload::QueryClarificationRequested(q) => {
            q.question = TRUNCATED_MARKER.to_string();
        }
        run_event::Payload::ContextBreakdown(b) => {
            b.recent_actions.truncate(1);
        }
        _ => {
            *payload = run_event::Payload::AssistantDelta(AssistantDelta {
                text_delta: TRUNCATED_MARKER.to_string(),
                kind: DeltaKind::Text as i32,
            });
        }
    }
}

fn shrink_largest(payload: &mut run_event::Payload, target: usize) -> bool {
    let target = target.max(512);
    match payload {
        run_event::Payload::ToolOutputDelta(d) if d.text_delta.len() > target => {
            d.text_delta = truncate_middle(&d.text_delta, target);
            true
        }
        run_event::Payload::AssistantDelta(d) if d.text_delta.len() > target => {
            d.text_delta = truncate_middle(&d.text_delta, target);
            true
        }
        run_event::Payload::ToolFinished(t) if t.output.len() > target => {
            t.output = truncate_middle(&t.output, target);
            true
        }
        run_event::Payload::PlanProposed(p) if p.plan_markdown.len() > target => {
            p.plan_markdown = truncate_middle(&p.plan_markdown, target);
            true
        }
        run_event::Payload::ApprovalRequested(a) if a.preview.len() > target => {
            a.preview = truncate_middle(&a.preview, target);
            true
        }
        run_event::Payload::ApprovalRequested(a) if a.arguments_json.len() > target => {
            a.arguments_json = truncate_middle(&a.arguments_json, target);
            true
        }
        run_event::Payload::ToolStarted(t) if t.arguments_json.len() > target => {
            t.arguments_json = truncate_middle(&t.arguments_json, target);
            true
        }
        run_event::Payload::ToolStarted(t) if t.preview.len() > target => {
            t.preview = truncate_middle(&t.preview, target);
            true
        }
        run_event::Payload::FilesChanged(f) if f.files.len() > 1 => {
            f.files.truncate(f.files.len() / 2);
            true
        }
        _ => false,
    }
}

fn payload_to_json(payload: &run_event::Payload) -> String {
    let event = ProtoRunEvent {
        run_id: String::new(),
        event_seq: 0,
        timestamp_ms: 0,
        payload: Some(payload.clone()),
    };
    proto_payload_to_json(&event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_protocol::v1::{ToolCallFinished, ToolOutputDelta};

    #[test]
    fn tool_output_delta_is_clipped_to_delta_budget() {
        let limits = StreamLimits {
            max_terminal_delta_bytes: 1024,
            ..StreamLimits::default_limits()
        };
        let mut payload = run_event::Payload::ToolOutputDelta(ToolOutputDelta {
            call_id: "c1".into(),
            text_delta: "x".repeat(50_000),
        });
        prepare_payload(&mut payload, &limits);
        if let run_event::Payload::ToolOutputDelta(d) = payload {
            assert!(d.text_delta.len() <= 1024);
        } else {
            panic!("expected tool output delta");
        }
    }

    #[test]
    fn oversized_tool_finished_fits_grpc_frame() {
        let limits = StreamLimits::default_limits();
        let mut event = ProtoRunEvent {
            run_id: "run-1".into(),
            event_seq: 42,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ToolFinished(ToolCallFinished {
                call_id: "c1".into(),
                ok: true,
                output: "x".repeat(30 * 1024 * 1024),
                output_bytes: 30 * 1024 * 1024,
                duration_ms: 1,
                side_evidence: None,
            })),
        };
        prepare_proto_run_event(&mut event, &limits);
        assert!(event.encoded_len() <= stream_send_cap_bytes());
        if let Some(run_event::Payload::ToolFinished(t)) = event.payload {
            assert!(t.output.len() < 30 * 1024 * 1024);
            assert!(t.output.contains("truncated") || t.output.contains("stream frame"));
        } else {
            panic!("expected tool finished");
        }
    }

    #[test]
    fn clamp_send_cap_never_exceeds_client_grpc_limit() {
        let limits = StreamLimits::default_limits();
        let mut event = ProtoRunEvent {
            run_id: "run-1".into(),
            event_seq: 99,
            timestamp_ms: 1,
            payload: Some(run_event::Payload::ApprovalRequested(
                laji_protocol::v1::ToolApprovalRequested {
                    call_id: "c1".into(),
                    tool_name: "builtin:write_file".into(),
                    arguments_json: "x".repeat(20 * 1024 * 1024),
                    reason: "write".into(),
                    preview: "y".repeat(20 * 1024 * 1024),
                    source: "policy:approval".into(),
                    risk: "".into(),
                    timeout_secs: 0,
                },
            )),
        };
        clamp_proto_run_event_for_send(&mut event, &limits);
        assert!(event.encoded_len() <= stream_send_cap_bytes());
    }
}
