//! 将 Loop 已组装的 messages 序列化为外部 Planner 可读文档。

use laji_core::{ChatMessage, Role};

/// 把 system / user / assistant / tool 消息压成 Markdown，供 Cursor Cloud 等后端消费。
pub fn format_planning_context(messages: &[ChatMessage]) -> String {
    let mut out = String::new();
    for m in messages {
        match m.role {
            Role::System => {
                out.push_str("### System\n");
                out.push_str(&m.content);
                out.push_str("\n\n");
            }
            Role::User => {
                out.push_str("### User\n");
                out.push_str(&m.content);
                out.push_str("\n\n");
            }
            Role::Assistant => {
                out.push_str("### Assistant\n");
                if !m.content.trim().is_empty() {
                    out.push_str(&m.content);
                    out.push('\n');
                }
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        out.push_str(&format!(
                            "- tool `{}` args `{}`\n",
                            tc.name, tc.arguments_json
                        ));
                    }
                }
                out.push('\n');
            }
            Role::Tool => {
                out.push_str("### Tool result");
                if let Some(id) = &m.tool_call_id {
                    out.push_str(&format!(" ({id})"));
                }
                out.push_str("\n");
                let body = if m.content.chars().count() > 8000 {
                    let head: String = m.content.chars().take(4000).collect();
                    let tail: String = m
                        .content
                        .chars()
                        .skip(m.content.chars().count() - 2000)
                        .collect();
                    format!("{head}\n…[truncated]…\n{tail}")
                } else {
                    m.content.clone()
                };
                out.push_str(&body);
                out.push_str("\n\n");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ChatMessage;

    #[test]
    fn formats_roles() {
        let msgs = vec![ChatMessage::system("rules"), ChatMessage::user("fix bug")];
        let s = format_planning_context(&msgs);
        assert!(s.contains("### System"));
        assert!(s.contains("rules"));
        assert!(s.contains("fix bug"));
    }
}
