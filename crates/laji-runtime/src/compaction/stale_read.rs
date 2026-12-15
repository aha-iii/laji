//! 只有后一次 `builtin:read_file` 覆盖同一文件的旧行区间，才折叠旧结果。

use std::collections::HashMap;
use std::ops::RangeInclusive;

use laji_core::{ChatMessage, Role};

const READ_FILE: &str = "builtin:read_file";

/// 在可压缩区内折叠 stale read；返回折叠的 read 条数。
pub fn collapse_stale_reads(messages: &mut [ChatMessage], plan: &Plan) -> u32 {
    let mut call_paths = HashMap::new();
    for m in messages.iter() {
        if m.role != Role::Assistant {
            continue;
        }
        let Some(tcs) = &m.tool_calls else {
            continue;
        };
        for tc in tcs {
            if tc.name != READ_FILE {
                continue;
            }
            if let Some(path) = read_path(&tc.arguments_json) {
                call_paths.insert(tc.id.clone(), path);
            }
        }
    }

    let (old, recent) = messages.split_at_mut(plan.cut);
    let mut recent_by_path: HashMap<&str, Vec<(&str, RangeInclusive<u32>)>> = HashMap::new();
    for m in recent.iter() {
        let Some((call_id, path, lines)) = read_page(m, &call_paths) else {
            continue;
        };
        recent_by_path.entry(path).or_default().push((call_id, lines));
    }

    let mut collapsed = 0u32;
    for m in old.iter_mut().skip(plan.task_user + 1) {
        let Some((call_id, path, old_lines)) = read_page(m, &call_paths) else {
            continue;
        };
        let Some(newer_pages) = recent_by_path.get(path) else {
            continue;
        };
        let Some((latest, _)) = newer_pages.iter().rev().find(|(id, lines)| {
            *id != call_id && lines.contains(old_lines.start()) && lines.contains(old_lines.end())
        }) else {
            continue;
        };
        m.content =
            format!("[Earlier read of `{path}` omitted; see tool result call_id={latest} below]");
        collapsed += 1;
    }
    collapsed
}

fn read_page<'a>(
    message: &'a ChatMessage,
    call_paths: &'a HashMap<String, String>,
) -> Option<(&'a str, &'a str, RangeInclusive<u32>)> {
    if message.role != Role::Tool || !message.parts.is_empty() {
        return None;
    }
    let call_id = message.tool_call_id.as_deref()?;
    let path = call_paths.get(call_id)?;
    let lines = numbered_line_range(&message.content)?;
    Some((call_id, path, lines))
}

/// Use the returned lines, since byte limits, EOF and tool failures can all
/// cause a result to cover less than the original request.
fn numbered_line_range(content: &str) -> Option<RangeInclusive<u32>> {
    let mut numbers = content.lines().map(|line| {
        line.split_once('|').and_then(|(n, _)| n.parse::<u32>().ok())
    });
    let first = numbers.next()??;
    if first == 0 {
        return None;
    }
    let mut last = first;
    let mut footer = false;
    for number in numbers {
        match number {
            Some(n) if !footer && last.checked_add(1) == Some(n) => last = n,
            Some(_) => return None,
            None => footer = true,
        }
    }
    Some(first..=last)
}

fn read_path(arguments_json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(arguments_json).ok()?;
    let path = v.get("path")?.as_str()?.trim();
    if path.is_empty() {
        return None;
    }
    Some(normalize_path(path))
}

fn normalize_path(path: &str) -> String {
    path.replace('\\', "/")
}

pub mod plan {
    use laji_context::is_dynamic_context_message;
    use laji_core::{ChatMessage, Role};

    use crate::compaction::SUMMARY_MARKER;

    pub struct Plan {
        /// 原始任务 user 消息下标（非 `[Context]`、非 summary）。
        pub task_user: usize,
        pub cut: usize,
    }

    pub fn plan(messages: &[ChatMessage], keep_recent_turns: usize) -> Option<Plan> {
        let task_user = messages.iter().position(|m| {
            m.role == Role::User
                && !is_dynamic_context_message(&m.content)
                && !m.content.starts_with(SUMMARY_MARKER)
        })?;
        let mut seen = 0usize;
        let mut cut = None;
        for (i, m) in messages.iter().enumerate().rev() {
            if m.role == Role::Assistant {
                seen += 1;
                if seen == keep_recent_turns {
                    cut = Some(i);
                    break;
                }
            }
        }
        let cut = cut?;
        if cut < task_user + 3 {
            return None;
        }
        Some(Plan { task_user, cut })
    }
}

pub use plan::Plan;

#[cfg(test)]
mod tests {
    use super::plan::plan;
    use super::*;
    use laji_core::{ChatMessage, ToolCallRecord};

    fn read_turn(id: &str, path: &str, body: &str) -> Vec<ChatMessage> {
        vec![
            ChatMessage::assistant_with_tools(
                "read",
                vec![ToolCallRecord {
                    id: id.into(),
                    name: READ_FILE.into(),
                    arguments_json: format!(r#"{{"path":"{path}"}}"#),
                }],
            ),
            ChatMessage::tool_result(id, body),
        ]
    }

    #[test]
    fn collapses_only_when_a_newer_read_covers_the_old_page() {
        let mut msgs = vec![ChatMessage::system("s"), ChatMessage::user("task")];
        msgs.extend(read_turn("c1", "src/a.rs", "2|OLD"));
        msgs.extend(read_turn("c2", "src/a.rs", "1|first\n2|NEW\n3|last\nEOF"));
        let p = plan(&msgs, 1).unwrap();
        assert_eq!(collapse_stale_reads(&mut msgs, &p), 1);
        assert!(msgs[3].content.contains("call_id=c2"));
        assert_eq!(msgs[5].content, "1|first\n2|NEW\n3|last\nEOF");
        assert_eq!(collapse_stale_reads(&mut msgs, &p), 0);
    }

    #[test]
    fn preserves_old_page_after_a_different_page_partial_read_or_error() {
        for newer in [
            "3030|another page",
            "1110|only the first line\nbudget exceeded",
            "1110|first\n[omitted]\n1111|second",
            "cannot read file",
        ] {
            let mut msgs = vec![ChatMessage::system("s"), ChatMessage::user("task")];
            let old = "1110|first\n1111|second";
            msgs.extend(read_turn("c1", "src/a.rs", old));
            msgs.extend(read_turn("c2", "src/a.rs", newer));
            let p = plan(&msgs, 1).unwrap();
            assert_eq!(collapse_stale_reads(&mut msgs, &p), 0, "{newer}");
            assert_eq!(msgs[3].content, old);
        }
    }
}
