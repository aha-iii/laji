//! Prompt envelope：static（可 prompt cache）与 dynamic（随 Run 变化）分离。
//!
//! OpenAI/DeepSeek：`system=static`，首条 `user` 为 `[Context]\n` + dynamic。
//! Anthropic：由 model 层把 dynamic 块映射为第二条 system（无 cache_control）。
//!
//! # 三段式：static / dynamic / recitation
//!
//! [`PromptEnvelope`] 有三条通道，落位与生命周期**各不相同**，不能合并：
//!
//! | 段 | 落位 | 变化频率 | 进 prompt cache 前缀 |
//! |---|---|---|---|
//! | `static_text` | `system` | 每 Run 一次 | ✅ |
//! | `dynamic_text` | `system` 之后（`[Context]` user） | 每轮可能变 | ✅（revision 未变时可整段省略） |
//! | `recitation_text` | **消息序列末尾**（`[Task state]`） | 每轮都发 | ❌（也正因此不会打断前缀） |
//!
//! recitation 单列一条通道的原因（Manus recitation 的同一判据）：这类
//! 「不知道它下一步就会做错」的状态，贴在**末尾**既吃近因优势，又因为它在 KV 前缀
//! 之外，每轮变化都不会让上游 cache 失效。放进 `dynamic_text` 则两头都不占：
//! 既埋在窗口开头，又让 `skip_unchanged_dynamic` 的 revision 每轮抖动。

use laji_core::{ChatMessage, Role};

/// 首条 context user 消息的固定前缀；Anthropic 适配层据此识别并提升为 system block。
///
/// 字面量定义在 `laji_core::prompt_markers`（「宿主注入的合成 user 消息」的单一来源，
/// 记忆抽取等下游也要用同一组标记），这里只做本地别名保持调用点不变。
pub use laji_core::prompt_markers::{DYNAMIC_CONTEXT_PREFIX, RECITATION_PREFIX};

/// 合并态 recitation 的尾巴标记（当末尾已是 user 消息时，recitation 附在它正文后）。
const RECITATION_TAIL_MARK: &str = "\n\n[Task state]\n";

/// 拆分后的 prompt 片段。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PromptEnvelope {
    pub static_text: String,
    pub dynamic_text: String,
    /// 贴在消息序列末尾的 recitation 段（拉闸协议提示等）；空 = 不注入。
    pub recitation_text: String,
}

impl PromptEnvelope {
    /// static + dynamic 合并（**不含** recitation）。
    ///
    /// recitation 的注入路径**唯一**：由 [`append_recitation`] 追加到消息序列末尾。
    /// 若在这里也拼一遍，`envelope_dynamic_as_first_user = false` 的调用方就会
    /// 在 system 里存一份、末尾再存一份，白白付两份 token。
    pub fn joined(&self) -> String {
        if self.dynamic_text.is_empty() {
            return self.static_text.clone();
        }
        if self.static_text.is_empty() {
            return self.dynamic_text.clone();
        }
        format!("{}\n\n{}", self.static_text, self.dynamic_text)
    }
}

/// 是否为 envelope 注入的 dynamic context user 消息（非用户真实 prompt）。
pub fn is_dynamic_context_message(content: &str) -> bool {
    content.starts_with(DYNAMIC_CONTEXT_PREFIX)
}

/// 去掉 dynamic context 前缀；非 context 消息原样返回。
pub fn strip_dynamic_context_prefix(content: &str) -> &str {
    content
        .strip_prefix(DYNAMIC_CONTEXT_PREFIX)
        .unwrap_or(content)
}

/// 是否为**独立成条**的 recitation user 消息。
pub fn is_recitation_message(content: &str) -> bool {
    content.starts_with(RECITATION_PREFIX)
}

/// 从正文里剥掉合并进去的 recitation 尾巴；没有则返回 `None`。
///
/// 用户 prompt 正文里出现 `\n\n[Task state]\n` 的概率极低，这里按**保留标记**处理：
/// 该串是 envelope 的私有分隔符，不应出现在用户输入中。
pub fn strip_recitation_tail(content: &str) -> Option<&str> {
    content
        .rfind(RECITATION_TAIL_MARK)
        .map(|idx| content[..idx].trim_end())
}

/// 剥掉 envelope 注入的 recitation，还原「这条消息本来是什么」。
///
/// 两种形态都处理：独立成条（整条为空）与合并进 user 正文（截掉尾巴）。
/// 主要给断言「用户可见内容」的调用方用——注入段不该出现在这类比较里。
pub fn strip_recitation(content: &str) -> &str {
    if is_recitation_message(content) {
        return "";
    }
    strip_recitation_tail(content).unwrap_or(content)
}

/// 把 recitation 段写到消息序列**末尾**（幂等：重复调用不会累积）。
///
/// 先摘掉上一轮的 recitation——独立成条的整条删，合并进 user 正文的按标记截断。
/// 落位规则：
/// - 末尾已是 user 消息 → 追加到该条正文尾部（避免连续两条 user，部分网关会合并或拒绝）；
/// - 末尾是 assistant / tool → 单独补一条 `[Task state]` user 消息。
///
/// `text` 为 `None` / 空白时只做清理，不注入——「没有 recitation」必须是显式的空，
/// 而不是把上一条陈旧 recitation 留在末尾。
pub fn append_recitation(messages: &mut Vec<ChatMessage>, text: Option<&str>) {
    messages.retain(|m| !(m.role == Role::User && is_recitation_message(&m.content)));
    for m in messages.iter_mut() {
        if m.role != Role::User {
            continue;
        }
        if let Some(stripped) = strip_recitation_tail(&m.content) {
            m.content = stripped.to_string();
        }
    }
    let Some(body) = text.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let block = format!("{RECITATION_PREFIX}{body}");
    match messages.last_mut() {
        Some(last) if last.role == Role::User => {
            if last.content.is_empty() {
                last.content = block;
            } else {
                last.content.push_str("\n\n");
                last.content.push_str(&block);
            }
        }
        _ => messages.push(ChatMessage::user(block)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_dynamic_context_prefix() {
        assert!(is_dynamic_context_message("[Context]\n# Repo\n"));
        assert!(!is_dynamic_context_message("fix the bug"));
    }

    #[test]
    fn recitation_is_not_dynamic_context() {
        let rec = format!("{RECITATION_PREFIX}goal: ship it");
        assert!(is_recitation_message(&rec));
        assert!(
            !is_dynamic_context_message(&rec),
            "recitation 必须落在 dynamic revision 之外，否则每轮 skip 判定都失效"
        );
    }

    #[test]
    fn appended_to_tail_user_message_without_duplicating() {
        let mut msgs = vec![ChatMessage::system("sys"), ChatMessage::user("fix the bug")];
        append_recitation(&mut msgs, Some("goal: ship it"));
        assert_eq!(msgs.len(), 2, "末尾是 user 时合并进该条，不新增消息");
        assert!(msgs[1].content.starts_with("fix the bug"));
        assert!(msgs[1].content.ends_with("[Task state]\ngoal: ship it"));

        append_recitation(&mut msgs, Some("goal: ship it, v2"));
        assert_eq!(msgs.len(), 2, "重复调用不得累积");
        assert_eq!(msgs[1].content.matches(RECITATION_PREFIX).count(), 1);
        assert!(msgs[1].content.ends_with("goal: ship it, v2"));
    }

    #[test]
    fn appended_as_own_message_after_tool_result() {
        let mut msgs = vec![
            ChatMessage::user("run the tests"),
            ChatMessage::tool_result("c1", "ok"),
        ];
        append_recitation(&mut msgs, Some("goal: ship it"));
        assert_eq!(msgs.len(), 3);
        assert!(is_recitation_message(&msgs[2].content));
        assert_eq!(msgs[2].role, Role::User);
        assert!(msgs[1].content.starts_with("ok"), "tool 正文不得被改写");
    }

    #[test]
    fn empty_recitation_removes_stale_one() {
        let mut msgs = vec![ChatMessage::user("do it")];
        append_recitation(&mut msgs, Some("goal: v1"));
        assert!(msgs[0].content.contains("[Task state]"));
        append_recitation(&mut msgs, None);
        assert_eq!(
            msgs[0].content, "do it",
            "无 recitation 时应摘掉陈旧 recitation"
        );
    }

    #[test]
    fn joined_covers_static_and_dynamic_only() {
        let env = PromptEnvelope {
            static_text: "S".into(),
            dynamic_text: "D".into(),
            recitation_text: "R".into(),
        };
        assert_eq!(
            env.joined(),
            "S\n\nD",
            "recitation 只能经 append_recitation 注入，joined 里再拼一次会重复付费"
        );
        let only_rec = PromptEnvelope {
            recitation_text: "R".into(),
            ..PromptEnvelope::default()
        };
        assert_eq!(only_rec.joined(), "");
    }
}
