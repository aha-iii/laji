//! Pre-turn snip：assistant 已给出文本回复后，折叠其前的 stale 只读 tool 交换（对标 Claude snipCompact）。

use laji_core::{ChatMessage, Role};

const SNIP_MARKER: &str = "[Snipped stale read-only tool exchange]";
// Leave room below the observed gateway limit of ten identical calls.
const REPEATED_READ_HISTORY_LIMIT: usize = 8;

const READONLY_TOOLS: &[&str] = &[
    "builtin:read_file",
    "builtin:grep",
    "builtin:glob",
    "builtin:list_dir",
    "builtin:lsp_symbol",
];

/// 在 `keep_recent_turns` 个最近 assistant 轮之外，折叠「只读 tool → 文本回复」僵尸链。
pub fn snip_zombie_readonly_chains(messages: &mut [ChatMessage], keep_recent_turns: usize) -> u32 {
    if messages.len() < 4 || keep_recent_turns == 0 {
        return 0;
    }
    let cut = snip_cut_index(messages, keep_recent_turns);
    if cut == 0 {
        return 0;
    }

    let mut snipped = 0u32;
    let mut i = 0usize;
    while i < cut {
        if messages[i].role != Role::Assistant {
            i += 1;
            continue;
        }
        let has_text = !messages[i].content.trim().is_empty();
        let no_tools = messages[i]
            .tool_calls
            .as_ref()
            .map(|t| t.is_empty())
            .unwrap_or(true);
        if !(has_text && no_tools) {
            i += 1;
            continue;
        }

        let mut to_snip: Vec<usize> = Vec::new();
        let mut j = i;
        while j > 0 {
            j -= 1;
            match messages[j].role {
                Role::Tool => {
                    if is_snippable_tool_result(&messages[j], messages) {
                        to_snip.push(j);
                        continue;
                    }
                    break;
                }
                Role::Assistant => {
                    if is_readonly_tool_calls(&messages[j]) {
                        to_snip.push(j);
                        continue;
                    }
                    break;
                }
                _ => break,
            }
        }

        if to_snip.len() >= 2 {
            for idx in to_snip {
                snip_message(&mut messages[idx]);
                snipped += 1;
            }
        }
        i += 1;
    }
    snipped
}

fn snip_cut_index(messages: &[ChatMessage], keep_recent_turns: usize) -> usize {
    let mut seen = 0usize;
    for (idx, m) in messages.iter().enumerate().rev() {
        if m.role != Role::Assistant {
            continue;
        }
        if m.tool_calls.as_ref().is_some_and(|t| !t.is_empty()) {
            continue;
        }
        if !m.content.trim().is_empty() {
            seen += 1;
            if seen >= keep_recent_turns {
                return idx;
            }
        }
    }
    0
}

fn is_readonly_tool_calls(m: &ChatMessage) -> bool {
    let Some(tcs) = &m.tool_calls else {
        return false;
    };
    !tcs.is_empty() && tcs.iter().all(|tc| is_readonly_tool_name(&tc.name))
}

fn is_snippable_tool_result(m: &ChatMessage, messages: &[ChatMessage]) -> bool {
    let Some(cid) = &m.tool_call_id else {
        return false;
    };
    messages.iter().any(|a| {
        a.role == Role::Assistant
            && a.tool_calls.as_ref().is_some_and(|tcs| {
                tcs.iter()
                    .any(|tc| tc.id == *cid && is_readonly_tool_name(&tc.name))
            })
    })
}

fn is_readonly_tool_name(name: &str) -> bool {
    READONLY_TOOLS.contains(&name) || name.starts_with("mcp:")
}

/// 完全重复的只读调用接近网关上限时折叠旧交换，只保留最后一次。
///
/// 为什么要独立于 `snip_zombie_readonly_chains`：那条只处理「有文本、无 tool_calls」
/// 的 assistant，而真正的重复调用恰恰是「有 tool_calls」的，一条都命中不了。
///
/// 不折叠的后果不是浪费 token，是 run 直接死：厂商网关有重复调用检测，同一个
/// `read_file` 连发到第 10 次时会以 `invalid_parameter_error` 掐断整条流（实测
/// 2026-11-19）。坏历史落库后每次重试原样重放，自愈不了。
///
/// 折叠方式保留 assistant 的正文（只摘掉重复的那次 tool_call），工具结果降级为
/// user 占位——不能留下无主的 `role=tool` 消息，OpenAI 兼容网关会直接 400。
pub fn dedupe_repeated_readonly_calls(messages: &mut [ChatMessage]) -> u32 {
    use std::collections::HashMap;

    let mut repeats: HashMap<String, (usize, usize)> = HashMap::new();
    for (i, m) in messages.iter().enumerate() {
        if let Some(sig) = single_readonly_signature(m) {
            let (count, last) = repeats.entry(sig).or_default();
            *count += 1;
            *last = i;
        }
    }
    if !repeats
        .values()
        .any(|(count, _)| *count >= REPEATED_READ_HISTORY_LIMIT)
    {
        return 0;
    }

    let mut drop_calls: Vec<usize> = Vec::new();
    let mut drop_results: Vec<usize> = Vec::new();
    for (i, m) in messages.iter().enumerate() {
        let Some(sig) = single_readonly_signature(m) else {
            continue;
        };
        let (count, last) = repeats[&sig];
        if count < REPEATED_READ_HISTORY_LIMIT || last == i {
            continue;
        }
        let Some(cid) = m
            .tool_calls
            .as_ref()
            .and_then(|t| t.first())
            .map(|tc| tc.id.clone())
        else {
            continue;
        };
        drop_calls.push(i);
        // 结果通常紧跟在 assistant 之后；跨过别的 assistant 就不再往后找，避免摘错配对。
        for (j, r) in messages.iter().enumerate().skip(i + 1) {
            if r.role == Role::Assistant {
                break;
            }
            if r.role == Role::Tool && r.tool_call_id.as_deref() == Some(cid.as_str()) {
                drop_results.push(j);
                break;
            }
        }
    }

    let mut n = 0u32;
    for idx in drop_calls {
        let m = &mut messages[idx];
        m.tool_calls = None;
        if m.content.trim().is_empty() {
            m.content = SNIP_MARKER.into();
        }
        n += 1;
    }
    for idx in drop_results {
        snip_message(&mut messages[idx]);
        n += 1;
    }
    n
}

/// 只认「单个、只读」的 tool_call：多调用批次拆开会破坏同一条 assistant 的语义，
/// 交给 `snip_zombie_readonly_chains` 与压缩处理。
fn single_readonly_signature(m: &ChatMessage) -> Option<String> {
    if m.role != Role::Assistant {
        return None;
    }
    let tcs = m.tool_calls.as_ref()?;
    if tcs.len() != 1 || !is_readonly_tool_name(&tcs[0].name) {
        return None;
    }
    let tc = &tcs[0];
    let canon = serde_json::from_str::<serde_json::Value>(&tc.arguments_json)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| tc.arguments_json.trim().to_string());
    Some(format!("{}\u{1}{canon}", tc.name))
}

fn snip_message(m: &mut ChatMessage) {
    // OpenAI/DeepSeek 要求 role=tool 必须带 tool_call_id；折叠后降级为 user 占位。
    if m.role == Role::Tool {
        m.role = Role::User;
    }
    m.content = SNIP_MARKER.into();
    m.tool_calls = None;
    m.tool_call_id = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolCallRecord;

    fn ro_assistant(id: &str) -> ChatMessage {
        ChatMessage::assistant_with_tools(
            String::new(),
            vec![ToolCallRecord {
                id: id.into(),
                name: "builtin:read_file".into(),
                arguments_json: r#"{"path":"a.rs"}"#.into(),
            }],
        )
    }

    #[test]
    fn dedupes_repeated_readonly_calls_keeping_last() {
        let mut msgs = vec![ChatMessage::user("task")];
        for i in 1..REPEATED_READ_HISTORY_LIMIT {
            let id = format!("c{i}");
            msgs.push(ro_assistant(&id));
            msgs.push(ChatMessage::tool_result(&id, "previous version"));
        }
        let before = serde_json::to_value(&msgs).unwrap();
        assert_eq!(dedupe_repeated_readonly_calls(&mut msgs), 0);
        assert_eq!(serde_json::to_value(&msgs).unwrap(), before);

        msgs.push(ro_assistant("last"));
        msgs.push(ChatMessage::tool_result("last", "current version"));
        let n = dedupe_repeated_readonly_calls(&mut msgs);
        assert_eq!(n as usize, 2 * (REPEATED_READ_HISTORY_LIMIT - 1));
        assert!(msgs[1].tool_calls.is_none());
        assert_eq!(msgs[2].content, SNIP_MARKER);
        assert_eq!(msgs.last().unwrap().content, "current version");
        assert_eq!(
            msgs[msgs.len() - 2].tool_calls.as_ref().unwrap()[0].id,
            "last"
        );
    }

    #[test]
    fn dedupe_leaves_no_orphan_tool_messages() {
        let mut msgs = vec![ChatMessage::user("task")];
        for i in 0..REPEATED_READ_HISTORY_LIMIT {
            let id = format!("c{i}");
            msgs.push(ro_assistant(&id));
            msgs.push(ChatMessage::tool_result(&id, "body"));
        }
        assert!(dedupe_repeated_readonly_calls(&mut msgs) > 0);
        let live_ids: Vec<String> = msgs
            .iter()
            .filter_map(|m| m.tool_calls.as_ref())
            .flatten()
            .map(|tc| tc.id.clone())
            .collect();
        for m in &msgs {
            if m.role == Role::Tool {
                assert!(
                    m.tool_call_id.as_ref().is_some_and(|id| live_ids.contains(id)),
                    "无主的 tool 结果会让网关直接 400: {:?}",
                    m
                );
            }
        }
    }

    #[test]
    fn dedupe_keeps_distinct_arguments() {
        let mut msgs = vec![
            ChatMessage::user("task"),
            ro_assistant("c1"),
            ChatMessage::tool_result("c1", "a"),
        ];
        for i in 0..3 {
            msgs.push(ChatMessage::assistant_with_tools(
                String::new(),
                vec![ToolCallRecord {
                    id: format!("d{i}"),
                    name: "builtin:read_file".into(),
                    arguments_json: format!(r#"{{"path":"a.rs","offset":{i}}}"#),
                }],
            ));
            msgs.push(ChatMessage::tool_result(&format!("d{i}"), "x"));
        }
        assert_eq!(dedupe_repeated_readonly_calls(&mut msgs), 0);
    }

    #[test]
    fn snips_readonly_chain_before_text_reply() {
        let mut msgs = vec![
            ChatMessage::system("s"),
            ChatMessage::user("[Context]\nx"),
            ChatMessage::user("task"),
            ro_assistant("c1"),
            ChatMessage::tool_result("c1", "file body"),
            ChatMessage::assistant("done"),
            ro_assistant("c2"),
            ChatMessage::tool_result("c2", "more"),
            ChatMessage::assistant("final"),
        ];
        let n = snip_zombie_readonly_chains(&mut msgs, 1);
        assert!(n >= 2);
        assert!(msgs[3].content.contains("Snipped"));
    }

    #[test]
    fn snipped_tool_results_are_not_role_tool() {
        let mut msgs = vec![
            ChatMessage::user("task"),
            ro_assistant("c1"),
            ChatMessage::tool_result("c1", "file body"),
            ChatMessage::assistant("done"),
            ro_assistant("c2"),
            ChatMessage::tool_result("c2", "more"),
            ChatMessage::assistant("final"),
        ];
        snip_zombie_readonly_chains(&mut msgs, 1);
        for m in &msgs {
            assert!(
                m.role != Role::Tool || m.tool_call_id.is_some(),
                "invalid tool message: {:?}",
                m
            );
        }
    }

    #[test]
    fn preserves_recent_turn_zone() {
        let mut msgs = vec![
            ChatMessage::user("task"),
            ro_assistant("c1"),
            ChatMessage::tool_result("c1", "x"),
            ChatMessage::assistant("recent"),
        ];
        let n = snip_zombie_readonly_chains(&mut msgs, 1);
        assert_eq!(n, 0);
        assert_eq!(msgs[2].content, "x");
    }
}
