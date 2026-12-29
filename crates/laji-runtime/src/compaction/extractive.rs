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
    // A spilled command has a short header containing the artifact path.
    let command = match lines.as_slice() {
        [header, _, "preview:", ..] if header.starts_with("[side output persisted:") => 3,
        _ => 0,
    };
    let failed = lines
        .get(command)
        .and_then(|line| line.strip_prefix("exit_code="))
        .and_then(|value| value.parse::<i32>().ok())
        .is_some_and(|code| code != 0);

    let mut scored: Vec<(usize, i32, usize)> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| (i, score_line(line, keywords), line.chars().count()))
        .collect();

    let has_diagnostics = failed && prioritize_diagnostics(&lines, &mut scored);
    let head_keep = if has_diagnostics {
        command + 1
    } else {
        3.min(n)
    };
    let tail_keep = if has_diagnostics {
        0
    } else {
        3.min(n.saturating_sub(head_keep))
    };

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
        if score < 0 || (score == 0 && picked.len() > head_keep + tail_keep) {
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
        out = out.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
    }
    out
}

// A failed test can print hundreds of matching paths before showing the
// actual error. Prefer distinct causes and the nearest source expression.
// Scores above 100 outrank the generic path/keyword heuristic (32 terms).
fn prioritize_diagnostics(lines: &[&str], scored: &mut [(usize, i32, usize)]) -> bool {
    let mut seen = std::collections::HashSet::new();
    for (i, &line) in lines.iter().enumerate() {
        if !laji_core::evidence::side_spill::is_failure_diagnostic(line) {
            continue;
        }
        if !seen.insert(line.trim()) {
            scored[i].1 = -1;
            continue;
        }
        scored[i].1 = 300;
        // Tracebacks often put a caret underline between source and error.
        if let Some(j) = (i.saturating_sub(2)..i)
            .rev()
            .find(|&j| !lines[j].trim_matches([' ', '\t', '^', '~']).is_empty())
        {
            if scored[j].1 >= 0 {
                scored[j].1 = scored[j].1.max(100);
            }
        }
    }
    if seen.is_empty() {
        return false;
    }
    // A persisted result ends with recovery instructions, not the test summary.
    let last = if lines
        .last()
        .is_some_and(|s| s.starts_with("recovery: use "))
    {
        lines.len() - 2
    } else {
        lines.len() - 1
    };
    if scored[last].1 >= 0 {
        scored[last].1 = scored[last].1.max(200);
    }
    true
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
    fn failed_command_keeps_distinct_diagnostics_before_repeated_test_names() {
        let mut log = String::from("exit_code=1\n--- stdout ---\n");
        for i in 0..54 {
            log.push_str(&format!(
                "suite_test.py:{i}: in test_bad_input_errors_{i}\n    data.split()\n    ^^^^^^^^^^\nE   AttributeError: wrong type\n"
            ));
        }
        log.push_str("    assert ok\nE   AssertionError: 缺少回调\n");
        for i in 0..55 {
            log.push_str(&format!(
                "FAILED suite_test.py::test_bad_input_errors_{i}\n"
            ));
        }
        log.push_str("55 failed in 0.1s\n");
        let out = select_lines(&log, &intent_keywords("fix failing tests"), 800);
        assert!(out.contains("exit_code=1") && out.contains("55 failed"));
        assert_eq!(out.matches("AttributeError: wrong type").count(), 1);
        assert!(out.contains("data.split()"));
        assert!(out.contains("AssertionError: 缺少回调"));
        assert!(out.chars().count() <= 800);
    }

    #[test]
    fn failed_command_keeps_assertion_values_despite_long_progress_lines() {
        let log = format!(
            "exit_code=101\n{}\nthread 'check' panicked at src/lib.rs:10:2:\nassertion failed\n  left: 12\n right: 21\n{}\ntest result: FAILED\n",
            ".".repeat(1000),
            "failed tests in src/lib.rs\n".repeat(50),
        );
        let out = select_lines(&log, &[], 400);
        for expected in [
            "exit_code=101",
            "panicked at",
            "left: 12",
            "right: 21",
            "test result: FAILED",
        ] {
            assert!(out.contains(expected), "lost {expected}");
        }
        assert!(out.chars().count() <= 400);
    }

    #[test]
    fn compacted_spill_keeps_recovery_path_and_distinct_failures() {
        let log = format!(
            "exit_code=1\n--- stdout ---\n{}E   KeyError: missing key\n{}E   TypeError: bad type\n{}2 failed, 90 passed\n",
            ".".repeat(1800) + "\n",
            "FAILED test_case.py::test_errors\n".repeat(200),
            "more output\n".repeat(400),
        );
        let path = ".laji/tool-results/example/call.json";
        let preview = laji_core::format_spill_reference(path, log.len(), &log, 1024);
        let out = select_lines(&preview, &[], 600);
        for expected in [
            path,
            "KeyError: missing key",
            "TypeError: bad type",
            "2 failed, 90 passed",
        ] {
            assert!(out.contains(expected), "lost {expected}");
        }
    }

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
