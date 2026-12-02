//! 从持久化 Run 事件回放 TokenMeter 侧车动作（压缩 / 剪枝），供 breakdown 与 eval 复用。

use laji_core::StoredRunEvent;

/// `recent_actions` 保留的最近动作条数。
///
/// 该列表只喂审计与调参线索（UI 不渲染），无需全历史；上限同时防止 payload 随 Run 变长。
pub const MAX_RECENT_ACTIONS: usize = 64;

/// 解析 `context_compacted` / `tool_result_pruned` payload，生成 breakdown `recent_actions`。
///
/// 刻意**不回读** `context_breakdown` 事件自带的 `actions`：那些字段本身就是本函数过去的输出，
/// 回读等于自乘，动作数会按事件轮次二次增长（曾把单条 payload 推到 97,930 项 / 4.1MB，
/// 落盘后单个会话缓存 41MB）。只从原始侧车事件重建，同一 id 重复出现时只保留最近一次。
pub fn replay_meter_actions(events: &[StoredRunEvent]) -> Vec<String> {
    let mut actions: Vec<String> = Vec::new();
    for e in events {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&e.payload_json) else {
            continue;
        };
        let action = match v.get("type").and_then(|t| t.as_str()) {
            Some("tool_result_pruned") => v
                .get("call_id")
                .and_then(|x| x.as_str())
                .map(|call_id| format!("pruned:{call_id}")),
            Some("context_compacted") => v
                .get("compaction_id")
                .and_then(|x| x.as_str())
                .map(|id| format!("compact:{id}")),
            _ => None,
        };
        let Some(action) = action else {
            continue;
        };
        if let Some(pos) = actions.iter().position(|a| *a == action) {
            actions.remove(pos);
        }
        actions.push(action);
    }
    if actions.len() > MAX_RECENT_ACTIONS {
        let dropped = actions.len() - MAX_RECENT_ACTIONS;
        actions.drain(0..dropped);
        actions.insert(0, format!("+{dropped} earlier"));
    }
    actions
}

/// 事件流末尾序号；无事件时为 0。
pub fn log_revision(events: &[StoredRunEvent]) -> u64 {
    events.last().map(|e| e.event_seq).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::StoredRunEvent;

    fn ev(seq: u64, json: &str) -> StoredRunEvent {
        StoredRunEvent {
            run_id: "run-1".into(),
            event_seq: seq,
            timestamp_ms: 1,
            payload_json: json.into(),
        }
    }

    #[test]
    fn replays_prune_and_compact_actions() {
        let events = vec![
            ev(
                1,
                r#"{"type":"tool_result_pruned","call_id":"c1","chars_before":500,"chars_after":120,"original_hash":"abc"}"#,
            ),
            ev(
                2,
                r#"{"type":"context_compacted","before":9000,"after":3000,"compaction_id":"uuid-1"}"#,
            ),
        ];
        let actions = replay_meter_actions(&events);
        assert_eq!(actions, vec!["pruned:c1", "compact:uuid-1"]);
        assert_eq!(log_revision(&events), 2);
    }
}
