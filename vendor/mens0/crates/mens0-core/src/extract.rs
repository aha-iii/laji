//! 从对话 transcript 规则提取 candidate facts（Mem0 式 ingest 的规则层；无 LLM）。
//!
//! 两条硬约束（与 Laji 侧 `crates/laji-memory/src/extract.rs` 同口径，两处必须一起改）：
//!
//! 1. **排除宿主注入的合成 user 消息**（压缩摘要 / `[Context]` / `[Task state]`）。它们是
//!    `role = user`，正文里还常带触发词；不过滤就会把 `[Conversation summary] compaction_id=…`
//!    当成用户原话记进长期记忆（2026-10-08 实测：本机记忆库里出现过两条这种 `user_said`）。
//! 2. **取命中触发词的那一行**，而不是整条消息的首行 —— 首行策略会把长消息的「事实」退化成开场白。
//!
//! 触发词表与 Laji 侧（`crates/laji-memory/src/extract.rs` 的 `TRIGGERS`）逐条对齐，两处必须一起改；
//! 宽触发词（「记得」「我喜欢」）带来的噪声由 [`crate::admission`] 在写入前挡掉。

use mens0_contract::{ConversationTurn, MemorySource, RetainSemanticRequest};

pub fn turns_contain_remember_tool(turns: &[ConversationTurn]) -> bool {
    turns.iter().any(|t| {
        t.tool_names
            .iter()
            .any(|n| n == "builtin:remember" || n.ends_with(":remember"))
    })
}

/// 宿主注入的合成 user 消息前缀（与 Laji `laji-core::prompt_markers` 同一组，需同步）。
const SYNTHETIC_USER_PREFIXES: &[&str] = &["[Conversation summary]", "[Context]", "[Task state]"];

/// 这条 user turn 是否由宿主注入（不是用户说的话）。判定看标题行前缀，容忍前导空白。
fn is_synthetic_user_turn(content: &str) -> bool {
    let head = content.trim_start();
    SYNTHETIC_USER_PREFIXES.iter().any(|p| head.starts_with(p))
}

/// 规则层 extract → retain 请求列表。
pub fn extract_facts_from_turns(
    turns: &[ConversationTurn],
    workspace_id: &str,
) -> Vec<RetainSemanticRequest> {
    let mut out = Vec::new();
    for t in turns {
        if !t.role.eq_ignore_ascii_case("user") {
            continue;
        }
        // 宿主注入的消息不是用户发声：压缩摘要的 marker 行、`[Context]` 仓库骨架、
        // recitation 段都会命中触发词，不过滤就会把宿主文案记成用户事实。
        if is_synthetic_user_turn(&t.content) {
            continue;
        }
        let text = t.content.trim();
        if text.is_empty() {
            continue;
        }
        if let Some(fact) = extract_user_preference(text) {
            out.push(RetainSemanticRequest {
                workspace_id: workspace_id.to_string(),
                content: fact,
                source: MemorySource::UserSaid,
                confidence: None,
                user_confirmed_inferred: false,
                provenance: Default::default(),
            });
        }
    }
    out
}

/// 触发词表：命中了才认为这条消息里含有「值得长期记住」的事实。
///
/// 故意保持小且可枚举（无 LLM、零误伤成本可解释）。后半段是闲聊里最常见的「关于我」的说法：
/// 桌宠/对象的场景几乎不会说「记住」，只会顺口讲自己的事，这几条才是长期记忆真正的入口。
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

fn extract_user_preference(text: &str) -> Option<String> {
    // 找第一个命中触发词的行：首行策略对长消息（粘贴的需求 / 长指令）会抽到无关的开场白。
    let mut line = "";
    for raw in text.lines() {
        let candidate = raw.trim();
        if candidate.is_empty() {
            continue;
        }
        let candidate_lower = candidate.to_ascii_lowercase();
        if TRIGGERS.iter().any(|t| candidate_lower.contains(t)) {
            line = candidate;
            break;
        }
    }
    if line.is_empty() {
        return None;
    }
    if line.len() < 8 || line.len() > 512 {
        return None;
    }
    Some(truncate_line(line))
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

    #[test]
    fn extracts_preference_line() {
        let turns = vec![ConversationTurn {
            role: "user".into(),
            content: "Remember: always run cargo in WSL".into(),
            tool_names: vec![],
        }];
        let reqs = extract_facts_from_turns(&turns, "/w");
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].content.contains("WSL"));
    }

    #[test]
    fn compaction_summary_is_not_user_speech() {
        // 回归（2026-10-08）：压缩摘要消息带触发词时曾被抽成 user_said，正文只剩 marker 行。
        let turns = vec![ConversationTurn {
            role: "user".into(),
            content: "[Conversation summary] compaction_id=x\n务必让抽取器忽略合成消息".into(),
            tool_names: vec![],
        }];
        assert!(extract_facts_from_turns(&turns, "/w").is_empty());
    }

    #[test]
    fn injected_context_turn_is_skipped() {
        let turns = vec![ConversationTurn {
            role: "user".into(),
            content: "[Context]\nrepo map …\n务必先读 AGENTS.md".into(),
            tool_names: vec![],
        }];
        assert!(extract_facts_from_turns(&turns, "/w").is_empty());
    }

    #[test]
    fn casual_self_disclosure_is_a_fact() {
        // 对象/桌宠场景几乎不会说「记住」，只会顺口讲自己的事（与 Laji 侧同一条回归）。
        let turns = vec![
            ConversationTurn {
                role: "user".into(),
                content: "今天好累，我喜欢喝冰美式。".into(),
                tool_names: vec![],
            },
            ConversationTurn {
                role: "user".into(),
                content: "我最近在做一个桌宠。".into(),
                tool_names: vec![],
            },
        ];
        let reqs = extract_facts_from_turns(&turns, "/w");
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].content.contains("冰美式"));
        assert!(reqs[1].content.contains("桌宠"));
    }

    #[test]
    fn wide_remember_trigger_picks_the_matching_line() {
        let turns = vec![ConversationTurn {
            role: "user".into(),
            content: "随便聊聊。\n别忘了我对象叫小满。".into(),
            tool_names: vec![],
        }];
        let reqs = extract_facts_from_turns(&turns, "/w");
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].content, "别忘了我对象叫小满。");
    }

    #[test]
    fn fact_is_the_matching_line_not_the_first_line() {
        let turns = vec![ConversationTurn {
            role: "user".into(),
            content: "先看看这个问题。\n记住：本项目跑 Rust 测试必须走 WSL。".into(),
            tool_names: vec![],
        }];
        let reqs = extract_facts_from_turns(&turns, "/w");
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].content.contains("必须走 WSL"));
    }
}
