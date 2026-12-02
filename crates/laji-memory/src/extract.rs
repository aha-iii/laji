//! Run 终态后从 transcript 规则提取 candidate facts（无 LLM）。
//!
//! # 边界（2026-10-08 实测后补）
//!
//! 只处理**用户真的说过的话**，因此有两条硬约束：
//!
//! 1. **排除宿主注入的合成 user 消息**（压缩摘要 / `[Context]` / recitation）。这些消息也是
//!    `Role::User`，正文里还常常带触发词（仓库规则里就有「务必」这类字眼），不过滤的后果是
//!    实测过的：本机记忆库出现 `user_said` 正文为 `[Conversation summary] compaction_id=…`。
//!    判定统一走 [`laji_core::is_synthetic_user_message`]。
//! 2. **取命中触发词的那一行**，而不是整条消息的首行。首行策略对长消息（粘贴的需求 / 长指令）
//!    会把「事实」退化成一句无关的开场白。
//!
//! 本模块是 **legacy（`state.db` memory）后端的抽取实现**；`mens0_embedded` 后端的同名规则层在
//! mens0 仓（`crates/mens0-core/src/extract.rs`），两处口径必须一致。

use laji_core::{is_synthetic_user_message, ChatMessage, MemorySource, MemoryWriteRequest, Role};

/// 触发词表：命中了才认为这条消息里含有「值得长期记住」的指令式事实。
///
/// 故意保持小且可枚举（无 LLM、零误伤成本可解释）；语义抽取交给 mens0 的混合召回与
/// 定期归纳作业。
const TRIGGERS: &[&str] = &[
    "remember that",
    "remember:",
    "always use",
    "never use",
    "prefer ",
    "from now on",
    "以后都用",
    "记住",
    "务必",
    // 闲聊里最常见的「关于我」的说法：桌宠/对象的场景几乎不会说「记住」，
    // 只会顺口讲自己的事，这几条是长期记忆真正的入口。准入仍会把「你还记得吗」
    // 这类半句/问句筛掉（legacy 走 `admission`，`mens0_embedded` 走 `mens0_core::admission`）。
    "我叫",
    "我喜欢",
    "我不喜欢",
    "我在做",
    "我在忙",
    "我最近",
    "我住",
    "我养",
    "我对象",
    "别忘",
    "记得",
];

/// candidate 正文的长度区间（字节）：太短没有复用价值，太长说明抽到的不是一条事实。
const FACT_MIN_BYTES: usize = 8;
const FACT_MAX_BYTES: usize = 512;

/// 从增量消息提取写入请求；主 agent 已 remember 时 caller 应 skip。
pub fn extract_candidates(messages: &[ChatMessage], workspace_id: &str) -> Vec<MemoryWriteRequest> {
    let mut out = Vec::new();
    for msg in messages {
        if msg.role != Role::User {
            continue;
        }
        if is_synthetic_user_message(&msg.content) {
            continue;
        }
        let text = msg.content.trim();
        if text.is_empty() {
            continue;
        }
        if let Some(fact) = extract_user_preference(text) {
            out.push(MemoryWriteRequest {
                workspace_id: workspace_id.to_string(),
                content: fact,
                source: MemorySource::UserSaid,
                confidence: None,
                tool_name: Some("memory_extract".into()),
                tool_call_id: None,
                user_confirmed_inferred: false,
            });
        }
    }
    out
}

/// 本轮是否已有 remember 写入（简化：assistant tool 名在 content 不可见，由 caller 传 flag）。
pub fn messages_contain_remember_tool(messages: &[ChatMessage]) -> bool {
    messages.iter().any(|m| {
        m.tool_calls
            .as_ref()
            .is_some_and(|tcs| tcs.iter().any(|tc| tc.name == "builtin:remember"))
    })
}

/// 从一条用户消息里取「偏好事实」：返回第一个命中触发词的行（trim 后）。
fn extract_user_preference(text: &str) -> Option<String> {
    let mut matched: Option<&str> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if is_trigger_line(line) {
            matched = Some(line);
            break;
        }
    }
    let line = matched?;
    if line.len() < FACT_MIN_BYTES || line.len() > FACT_MAX_BYTES {
        return None;
    }
    Some(truncate_line(line))
}

/// 该行是否含任一触发词（大小写不敏感；空行不算）。
fn is_trigger_line(line: &str) -> bool {
    if line.is_empty() {
        return false;
    }
    let lower = line.to_ascii_lowercase();
    TRIGGERS.iter().any(|trigger| lower.contains(trigger))
}

fn truncate_line(s: &str) -> String {
    if s.len() <= 1024 {
        return s.to_string();
    }
    format!("{}…", &s[..1020])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn events(messages: &[ChatMessage]) -> Vec<String> {
        extract_candidates(messages, "/w")
            .into_iter()
            .map(|req| req.content)
            .collect()
    }

    #[test]
    fn extracts_preference_line() {
        let msgs = vec![ChatMessage::user("Remember: always run cargo in WSL")];
        let reqs = extract_candidates(&msgs, "/w");
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].content.contains("WSL"));
    }

    #[test]
    fn compaction_summary_is_not_user_speech() {
        // 回归（2026-10-08）：压缩摘要消息带触发词时曾被抽成 `user_said`，正文只剩 marker 行。
        let summary = format!(
            "{} compaction_id=92c2e6c6c38a2bd7\n\
             Earlier turns of this session were compacted to save context.\n\n\
             ## Original task\n评审记忆架构\n\n## Key findings\n务必让抽取器忽略合成消息",
            laji_core::SUMMARY_MARKER,
        );
        assert!(events(&[ChatMessage::user(summary)]).is_empty());
    }

    #[test]
    fn injected_context_and_recitation_are_skipped() {
        let ctx = format!(
            "{}repo map …\n务必先读 AGENTS.md",
            laji_core::DYNAMIC_CONTEXT_PREFIX
        );
        let rec = format!("{}- 下一步：记住跑 WSL 测试", laji_core::RECITATION_PREFIX);
        assert!(events(&[ChatMessage::user(ctx)]).is_empty());
        assert!(events(&[ChatMessage::user(rec)]).is_empty());
    }

    #[test]
    fn fact_is_the_matching_line_not_the_first_line() {
        // 长消息：开头是寒暄，只有第三行才是可复用事实。
        let msg = "先看看这个问题。\n随便说说，不要当事实。\n记住：本项目跑 Rust 测试必须走 WSL。\n其余略。";
        assert_eq!(
            events(&[ChatMessage::user(msg)]),
            vec!["记住：本项目跑 Rust 测试必须走 WSL。"]
        );
    }

    #[test]
    fn casual_self_disclosure_is_a_fact() {
        // 对象/桌宠场景几乎不会说「记住」，只会顺口讲自己的事。
        assert_eq!(
            events(&[ChatMessage::user("今天好累，我喜欢喝冰美式。")]),
            vec!["今天好累，我喜欢喝冰美式。"]
        );
        assert_eq!(
            events(&[ChatMessage::user("我最近在做一个桌宠。")]),
            vec!["我最近在做一个桌宠。"]
        );
    }

    #[test]
    fn short_or_oversized_lines_are_rejected() {
        assert!(events(&[ChatMessage::user("记住")]).is_empty());
        let long = format!("记住：{}", "细节".repeat(400));
        assert!(events(&[ChatMessage::user(long)]).is_empty());
    }

    #[test]
    fn assistant_messages_are_ignored() {
        let msg = ChatMessage::assistant("记住：以后都用 rg");
        assert!(events(&[msg]).is_empty());
    }
}
