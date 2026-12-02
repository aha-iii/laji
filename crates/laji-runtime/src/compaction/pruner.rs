//! 压缩前对超长 tool result 做确定性 head/tail 剪枝（零 LLM）。

use laji_core::{ChatMessage, Role};
use sha2::{Digest, Sha256};

use super::head_tail;
use super::tool_guard;

/// 单条 tool result 剪枝明细；供 `ToolResultPruned` 事件与 SessionToolCache 同步。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrunedToolRecord {
    pub call_id: String,
    pub chars_before: u32,
    pub chars_after: u32,
    pub original_hash: String,
    /// 剪枝前全文；持久化到 `pruned_tool_blobs` 供 UI 恢复。
    pub original_content: Option<String>,
}

/// 返回 (saved chars, per-call records)。
pub fn prune_tool_results(
    messages: &mut [ChatMessage],
    max_chars: usize,
    keep_recent_turns: usize,
) -> (u32, Vec<PrunedToolRecord>) {
    if max_chars == 0 {
        return (0, Vec::new());
    }
    let names = tool_guard::tool_call_names(messages);
    let hot_cut = tool_guard::hot_zone_cut(messages, keep_recent_turns);
    let mut saved = 0u32;
    let mut records = Vec::new();
    for (idx, m) in messages.iter_mut().enumerate() {
        if m.role != Role::Tool {
            continue;
        }
        let call_id = match m.tool_call_id.as_deref() {
            Some(id) if !id.is_empty() => id.to_string(),
            _ => continue,
        };
        let tool_name = names.get(&call_id).map(String::as_str);
        if tool_guard::should_skip_prune(idx, tool_name, hot_cut) {
            continue;
        }
        let before = m.content.chars().count();
        if before <= max_chars {
            continue;
        }
        let original_hash = content_hash(&m.content);
        let original_content = m.content.clone();
        m.content = head_tail(&m.content, max_chars);
        let after = m.content.chars().count();
        saved = saved.saturating_add((before.saturating_sub(after)) as u32);
        records.push(PrunedToolRecord {
            call_id,
            chars_before: before as u32,
            chars_after: after as u32,
            original_hash,
            original_content: Some(original_content),
        });
    }
    (saved, records)
}

pub(crate) fn content_hash(content: &str) -> String {
    let mut h = Sha256::new();
    h.update(content.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ChatMessage;

    #[test]
    fn prunes_long_tool_output() {
        let mut msgs = vec![ChatMessage::tool_result("c1", "x".repeat(500))];
        let (saved, records) = prune_tool_results(&mut msgs, 100, 2);
        assert!(saved > 0);
        assert!(msgs[0].content.contains("chars omitted"));
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].call_id, "c1");
        assert!(records[0].chars_before > records[0].chars_after);
        assert_eq!(
            records[0].chars_after,
            msgs[0].content.chars().count() as u32
        );
    }
}
