//! 压缩区内 assistant 正文的确定性 tier 缩写（零 LLM，可选）。

use laji_core::{ChatMessage, Role};

use super::pipeline::head_tail;
use super::stale_read::Plan;

/// 单条 assistant 正文超过此字符数才 caveman。
const CAVEMAN_TRIGGER_CHARS: usize = 480;
/// 缩写后保留的大致字符预算。
const CAVEMAN_MAX_CHARS: usize = 220;

/// 对 `plan` 压缩区内的 assistant 正文做 head/tail 缩写；返回节省的字符数。
pub fn caveman_assistant_text(messages: &mut [ChatMessage], plan: &Plan) -> u32 {
    let mut saved = 0u32;
    for m in messages.iter_mut().take(plan.cut).skip(plan.task_user + 1) {
        if m.role != Role::Assistant {
            continue;
        }
        if m.tool_calls.as_ref().is_some_and(|t| !t.is_empty()) && m.content.trim().is_empty() {
            continue;
        }
        let before = m.content.chars().count();
        if before <= CAVEMAN_TRIGGER_CHARS {
            continue;
        }
        m.content = head_tail(&m.content, CAVEMAN_MAX_CHARS);
        let after = m.content.chars().count();
        saved = saved.saturating_add((before.saturating_sub(after)) as u32);
    }
    saved
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ChatMessage;

    #[test]
    fn abbreviates_long_assistant_in_compact_zone() {
        let mut msgs = vec![
            ChatMessage::system("s"),
            ChatMessage::user("task"),
            ChatMessage::assistant("x".repeat(600)),
            ChatMessage::assistant("mid"),
            ChatMessage::assistant("recent"),
        ];
        let plan = Plan {
            task_user: 1,
            cut: 4,
        };
        let saved = caveman_assistant_text(&mut msgs, &plan);
        assert!(saved > 0);
        assert!(msgs[2].content.contains("chars omitted"));
        assert_eq!(msgs[3].content, "mid");
        assert_eq!(msgs[4].content, "recent");
    }
}
