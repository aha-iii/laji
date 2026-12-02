//! 同一 path 的多次 `builtin:read_file` 只保留最新 tool result。

use std::collections::HashMap;

use laji_core::{ChatMessage, Role};

const READ_FILE: &str = "builtin:read_file";

/// 在可压缩区内折叠 stale read；返回折叠的 read 条数。
pub fn collapse_stale_reads(messages: &mut [ChatMessage], plan: &Plan) -> u32 {
    let mut call_meta: HashMap<String, (String, String)> = HashMap::new();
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
                call_meta.insert(tc.id.clone(), (path, tc.id.clone()));
            }
        }
    }

    let mut last_by_path: HashMap<String, String> = HashMap::new();
    for m in messages[plan.cut..].iter() {
        if m.role != Role::Tool {
            continue;
        }
        let Some(cid) = &m.tool_call_id else {
            continue;
        };
        let Some((path, _)) = call_meta.get(cid) else {
            continue;
        };
        last_by_path.insert(path.clone(), cid.clone());
    }

    let mut collapsed = 0u32;
    for m in messages.iter_mut().take(plan.cut).skip(plan.task_user + 1) {
        if m.role != Role::Tool {
            continue;
        }
        let Some(cid) = m.tool_call_id.clone() else {
            continue;
        };
        let Some((path, _)) = call_meta.get(&cid) else {
            continue;
        };
        let Some(latest) = last_by_path.get(path) else {
            continue;
        };
        if *latest == cid {
            continue;
        }
        m.content =
            format!("[Earlier read of `{path}` omitted; see tool result call_id={latest} below]");
        collapsed += 1;
    }
    collapsed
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
    fn collapses_earlier_read_of_same_path() {
        let mut msgs = vec![ChatMessage::system("s"), ChatMessage::user("task")];
        msgs.extend(read_turn("c1", "src/a.rs", "OLD"));
        msgs.extend(read_turn("c2", "src/a.rs", "NEW"));
        let p = plan(&msgs, 1).unwrap();
        assert_eq!(collapse_stale_reads(&mut msgs, &p), 1);
        assert!(msgs[3].content.contains("omitted"));
        assert_eq!(msgs[5].content, "NEW");
    }
}
