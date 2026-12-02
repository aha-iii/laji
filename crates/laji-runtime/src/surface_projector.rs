//! 从 `run_events` 与 `run_messages` 推导 Context Surface。
//!
//! - `projector_authoritative = false`（默认）：正文以 store messages 为准，events 校验 prune 元数据。
//! - `projector_authoritative = true`：对 messages 应用 events 中的 prune 对齐后再送模型。

use laji_core::{ChatMessage, Role, StoredRunEvent};

use crate::token_meter::{log_revision, replay_meter_actions};

/// Surface 投影：messages + 事件回放 metadata。
#[derive(Debug, Clone)]
pub struct SurfaceProjection {
    pub messages: Vec<ChatMessage>,
    pub log_revision: u64,
    pub recent_actions: Vec<String>,
    /// 事件与 messages 不一致时的可观测警告（不阻断 Run）。
    pub anomalies: Vec<String>,
}

pub struct SurfaceProjector;

impl SurfaceProjector {
    /// 投影 messages；`authoritative` 时按 events 对齐 tool prune 后再返回。
    pub fn project(
        messages: &[ChatMessage],
        events: &[StoredRunEvent],
        authoritative: bool,
    ) -> SurfaceProjection {
        let recent_actions = replay_meter_actions(events);
        let log_revision = log_revision(events);
        let mut msgs = messages.to_vec();
        if authoritative {
            apply_prune_events(&mut msgs, events);
        }
        let anomalies = verify_prune_events(&msgs, events);
        SurfaceProjection {
            messages: msgs,
            log_revision,
            recent_actions,
            anomalies,
        }
    }
}

fn apply_prune_events(messages: &mut [ChatMessage], events: &[StoredRunEvent]) {
    for e in events {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&e.payload_json) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("tool_result_pruned") {
            continue;
        }
        let Some(call_id) = v.get("call_id").and_then(|x| x.as_str()) else {
            continue;
        };
        let chars_after = v.get("chars_after").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
        let Some(tool) = messages
            .iter_mut()
            .find(|m| m.role == Role::Tool && m.tool_call_id.as_deref() == Some(call_id))
        else {
            continue;
        };
        let actual = tool.content.chars().count();
        if chars_after == 0 || actual <= chars_after {
            continue;
        }
        tool.content = tool.content.chars().take(chars_after).collect();
    }
}

fn verify_prune_events(messages: &[ChatMessage], events: &[StoredRunEvent]) -> Vec<String> {
    let mut out = Vec::new();
    for e in events {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&e.payload_json) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("tool_result_pruned") {
            continue;
        }
        let Some(call_id) = v.get("call_id").and_then(|x| x.as_str()) else {
            continue;
        };
        let chars_after = v.get("chars_after").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
        let Some(tool) = messages
            .iter()
            .find(|m| m.role == Role::Tool && m.tool_call_id.as_deref() == Some(call_id))
        else {
            out.push(format!(
                "prune event for missing tool message call_id={call_id}"
            ));
            continue;
        };
        let actual = tool.content.chars().count();
        if chars_after > 0 && actual != chars_after {
            out.push(format!(
                "prune chars_after mismatch call_id={call_id}: event={chars_after} message={actual}"
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::StoredRunEvent;

    #[test]
    fn projects_actions_and_detects_prune_drift() {
        let msgs = vec![ChatMessage::tool_result("c1", "short".repeat(50))];
        let events = vec![StoredRunEvent {
            run_id: "r1".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload_json: r#"{"type":"tool_result_pruned","call_id":"c1","chars_before":500,"chars_after":120,"original_hash":"x"}"#
                .into(),
        }];
        let p = SurfaceProjector::project(&msgs, &events, false);
        assert_eq!(p.recent_actions, vec!["pruned:c1"]);
        assert_eq!(p.log_revision, 1);
        assert!(!p.anomalies.is_empty());
    }

    #[test]
    fn authoritative_applies_prune_to_messages() {
        let msgs = vec![ChatMessage::tool_result("c1", "x".repeat(200))];
        let events = vec![StoredRunEvent {
            run_id: "r1".into(),
            event_seq: 1,
            timestamp_ms: 1,
            payload_json: r#"{"type":"tool_result_pruned","call_id":"c1","chars_before":500,"chars_after":50,"original_hash":"x"}"#
                .into(),
        }];
        let p = SurfaceProjector::project(&msgs, &events, true);
        assert_eq!(p.messages[0].content.chars().count(), 50);
        assert!(p.anomalies.is_empty());
    }
}
