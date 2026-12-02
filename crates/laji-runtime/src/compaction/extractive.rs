//! 代码域 extractive 压缩：超长 tool result 按 intent 选行保留，避免 paraphrase 丢 path/符号。
//!
//! 在 head/tail [`prune_tool_results`] 之前运行；只改 tool 消息正文，不删 call 记录。

use laji_context::is_dynamic_context_message;
use laji_core::{ChatMessage, Role};

use super::tool_guard;
use super::SUMMARY_MARKER;

/// 对超长 tool result 做 extractive 选行；返回节省的字符数。
pub fn extractive_tool_results(
    messages: &mut [ChatMessage],
    intent: &str,
    trigger_chars: usize,
    max_output_chars: usize,
    keep_recent_turns: usize,
) -> u32 {
    if trigger_chars == 0 || max_output_chars == 0 {
        return 0;
    }
    let paths = tool_guard::read_call_paths(messages);
    let names = tool_guard::tool_call_names(messages);
    let hot_cut = tool_guard::hot_zone_cut(messages, keep_recent_turns);
    let keywords = intent_keywords(intent);
    let mut saved = 0u32;
    for (idx, m) in messages.iter_mut().enumerate() {
        if m.role != Role::Tool {
            continue;
        }
        let tool_name = m
            .tool_call_id
            .as_deref()
            .and_then(|id| names.get(id).map(String::as_str));
        if tool_guard::should_skip_extractive(
            idx,
            m.tool_call_id.as_deref(),
            tool_name,
            &paths,
            hot_cut,
        ) {
            continue;
        }
        let before = m.content.chars().count();
        if before <= trigger_chars {
            continue;
        }
        let selected = select_lines(&m.content, &keywords, max_output_chars);
        if selected.chars().count() >= before {
            continue;
        }
        let after = selected.chars().count();
        saved = saved.saturating_add((before.saturating_sub(after)) as u32);
        m.content = selected;
    }
    saved
}

/// 从 messages 取原始任务 user 正文，供 extractive intent。
pub fn task_intent_from_messages(messages: &[ChatMessage]) -> String {
    messages
        .iter()
        .find(|m| {
            m.role == Role::User
                && !is_dynamic_context_message(&m.content)
                && !m.content.starts_with(SUMMARY_MARKER)
        })
        .map(|m| m.content.clone())
        .unwrap_or_default()
}

fn intent_keywords(intent: &str) -> Vec<String> {
    let mut out: Vec<String> = intent
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '/')
        .filter(|w| w.len() >= 3)
        .map(|w| w.to_ascii_lowercase())
        .collect();
    out.sort_unstable();
    out.dedup();
    out.truncate(32);
    out
}

fn select_lines(content: &str, keywords: &[String], max_chars: usize) -> String {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return content.to_string();
    }
    let n = lines.len();
    let head_keep = 3.min(n);
    let tail_keep = 3.min(n.saturating_sub(head_keep));

    let mut scored: Vec<(usize, i32, usize)> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| (i, score_line(line, keywords), line.chars().count()))
        .collect();

    let mut picked: std::collections::BTreeSet<usize> = (0..head_keep).collect();
    for i in n.saturating_sub(tail_keep)..n {
        picked.insert(i);
    }

    scored.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut used = picked
        .iter()
        .map(|&i| lines[i].chars().count() + 1)
        .sum::<usize>();
    let header_budget = 80usize;
    let budget = max_chars.saturating_sub(header_budget);

    for (i, score, len) in scored {
        if score <= 0 && picked.len() > head_keep + tail_keep {
            continue;
        }
        if picked.contains(&i) {
            continue;
        }
        if used + len + 1 > budget {
            continue;
        }
        picked.insert(i);
        used += len + 1;
    }

    let mut ordered: Vec<usize> = picked.into_iter().collect();
    ordered.sort_unstable();
    let retained = ordered.len();
    let mut out = String::with_capacity(max_chars.min(used + header_budget));
    out.push_str(&format!(
        "[Extractive selection: {retained}/{} lines retained; identifiers/paths preserved]\n",
        n
    ));
    for (pos, i) in ordered.iter().enumerate() {
        if pos > 0 {
            out.push('\n');
        }
        out.push_str(lines[*i]);
    }
    if out.chars().count() > max_chars {
        out = out.chars().take(max_chars).collect();
        out.push('…');
    }
    out
}

fn score_line(line: &str, keywords: &[String]) -> i32 {
    let lower = line.to_ascii_lowercase();
    let mut score = 0i32;
    if looks_like_path(line) {
        score += 3;
    }
    if lower.contains("error")
        || lower.contains("failed")
        || lower.contains("panic")
        || lower.contains("exception")
        || lower.contains("warning")
    {
        score += 4;
    }
    for kw in [
        "fn ", "class ", "def ", "struct ", "enum ", "impl ", "import ", "package ", "function",
        "const ", "let ", "var ", "pub ", "async ", "trait ",
    ] {
        if lower.contains(kw) {
            score += 2;
            break;
        }
    }
    if line.contains('|') && line.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        score += 1;
    }
    for kw in keywords {
        if lower.contains(kw.as_str()) {
            score += 2;
        }
    }
    score
}

fn looks_like_path(s: &str) -> bool {
    let t = s.trim();
    t.contains('/')
        || t.contains('\\')
        || t.contains(".rs")
        || t.contains(".py")
        || t.contains(".go")
        || t.contains(".ts")
        || t.contains(".tsx")
        || t.contains(".js")
        || t.contains(".toml")
        || t.contains(".yaml")
        || t.contains(".json")
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ChatMessage;

    #[test]
    fn shrinks_long_tool_output_preserving_error_line() {
        let mut body = String::from("1|fn main() {\n");
        for i in 2..80 {
            body.push_str(&format!("{i}|    filler line number {i}\n"));
        }
        body.push_str("80|Error: compile failed at src/lib.rs:42\n");
        let mut msgs = vec![ChatMessage::tool_result("c1", body)];
        let saved = extractive_tool_results(&mut msgs, "fix compile error in lib.rs", 200, 400, 2);
        assert!(saved > 0);
        assert!(msgs[0].content.contains("Extractive selection"));
        assert!(msgs[0].content.contains("Error: compile failed"));
        assert!(msgs[0].content.contains("fn main"));
    }

    #[test]
    fn skips_short_tool_output() {
        let mut msgs = vec![ChatMessage::tool_result("c1", String::from("short"))];
        assert_eq!(extractive_tool_results(&mut msgs, "task", 100, 50, 2), 0);
    }

    #[test]
    fn skips_hot_zone_and_skill_reads() {
        use laji_core::ToolCallRecord;
        let long = "x".repeat(3000);
        let mut msgs = vec![
            ChatMessage::system("s"),
            ChatMessage::user("task"),
            ChatMessage::assistant_with_tools(
                "go",
                vec![ToolCallRecord {
                    id: "c-old".into(),
                    name: "builtin:read_file".into(),
                    arguments_json: r#"{"path":"src/old.rs"}"#.into(),
                }],
            ),
            ChatMessage::tool_result("c-old", long.clone()),
            ChatMessage::assistant_with_tools(
                "skill",
                vec![ToolCallRecord {
                    id: "c-skill".into(),
                    name: "builtin:read_file".into(),
                    arguments_json: r#"{"path":".laji/skills/demo/SKILL.md"}"#.into(),
                }],
            ),
            ChatMessage::tool_result("c-skill", long.clone()),
            ChatMessage::assistant("recent"),
            ChatMessage::assistant_with_tools(
                "recent read",
                vec![ToolCallRecord {
                    id: "c-hot".into(),
                    name: "builtin:read_file".into(),
                    arguments_json: r#"{"path":"src/hot.rs"}"#.into(),
                }],
            ),
            ChatMessage::tool_result("c-hot", long),
        ];
        let before_old = msgs[3].content.clone();
        let before_skill = msgs[5].content.clone();
        let before_hot = msgs[8].content.clone();
        let saved = extractive_tool_results(&mut msgs, "api demo", 500, 800, 1);
        assert_eq!(saved, 0, "all read_file results skip extractive");
        assert_eq!(
            msgs[3].content, before_old,
            "old-zone read_file is evidence"
        );
        assert_eq!(msgs[5].content, before_skill, "skill read is exempt");
        assert_eq!(msgs[8].content, before_hot, "hot-zone read is exempt");
    }

    #[test]
    fn still_extracts_long_grep() {
        use laji_core::ToolCallRecord;
        let mut body = String::from("src/a.rs:1:hit\n");
        for i in 2..80 {
            body.push_str(&format!("src/a.rs:{i}:filler {i}\n"));
        }
        body.push_str("src/lib.rs:42:Error: compile failed\n");
        let mut msgs = vec![
            ChatMessage::user("fix compile error in lib.rs"),
            ChatMessage::assistant_with_tools(
                "grep",
                vec![ToolCallRecord {
                    id: "c-grep".into(),
                    name: "builtin:grep".into(),
                    arguments_json: r#"{"pattern":"Error"}"#.into(),
                }],
            ),
            ChatMessage::tool_result("c-grep", body),
        ];
        let saved = extractive_tool_results(&mut msgs, "fix compile error in lib.rs", 200, 400, 2);
        assert!(saved > 0);
        assert!(msgs[2].content.contains("Extractive selection"));
    }
}
