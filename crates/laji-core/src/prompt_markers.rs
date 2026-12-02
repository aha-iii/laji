//! 宿主注入的**合成 user 消息**标记前缀（单一来源）。
//!
//! 对话里有些 `user` 消息不是用户说的，而是宿主按固定格式注入的：
//!
//! | 前缀 | 写入者 | 作用 |
//! |------|--------|------|
//! | `[Conversation summary] ` | `laji-runtime::compaction` | L4 压缩后替换中间段（保留任务与五段摘要） |
//! | `[Context]\n` | `laji-context::envelope` | 首条 dynamic 上下文（规则 / repo map / 记忆段…） |
//! | `[Task state]\n` | `laji-context::envelope` | 每轮重发的 recitation 段 |
//!
//! # 为什么单独成模块
//!
//! 下游凡是按「`role == User` 就当作用户发声」做判断的地方，都必须能一眼排除它们：
//! 记忆事实抽取、摘要抽取、陈旧读取折叠。漏掉的代价是实测过的 —— 2026-10-08 本机记忆库里
//! 出现了两条 `user_said` 条目，正文是 `[Conversation summary] compaction_id=…`：压缩摘要
//! 消息带触发词（仓库规则里就有「务必」这类字眼），抽取器于是把它当用户原话记了下来。
//!
//! 这些前缀是**消息格式契约**，所以放 domain 层（`laji-core`），由格式的所有者
//! （`laji-context` / `laji-runtime`）re-export 使用，而不是各自复制字面量。

/// L4 压缩摘要消息的固定前缀；后面紧接 `compaction_id=<id>`。
///
/// 写入方：`laji-runtime::compaction::pipeline`（`apply_compaction_plan`）。
pub const SUMMARY_MARKER: &str = "[Conversation summary]";

/// 首条 dynamic 上下文 user 消息的固定前缀（含换行，写入方保证紧跟换行）。
///
/// 写入方：`laji-context::envelope`。Anthropic 适配层也据它识别并提升为 system block。
pub const DYNAMIC_CONTEXT_PREFIX: &str = "[Context]\n";

/// 末尾 recitation 段的固定前缀（每轮都发，不参与省略逻辑）。
///
/// 写入方：`laji-context::envelope`。
pub const RECITATION_PREFIX: &str = "[Task state]\n";

/// 全部合成 user 消息前缀 —— [`is_synthetic_user_message`] 的唯一数据源。
pub const SYNTHETIC_USER_MESSAGE_PREFIXES: &[&str] =
    &[SUMMARY_MARKER, DYNAMIC_CONTEXT_PREFIX, RECITATION_PREFIX];

/// 这条 `user` 消息是否是宿主注入的合成消息（不是用户说的话）。
///
/// 判定：去掉前缀里用于分段的尾部换行后按 `starts_with` 比较，且容忍消息整体前导空白。
/// 由此 `[Conversation summary] compaction_id=…`、`[Context]\nrepo map…`、
/// `[Task state]\n…` 都能命中，而普通发言不会。
///
/// 代价是「真的以 `[Context]` 开头的用户发言」会被判成合成消息 —— 可接受：这三种字面量
/// 正是本仓其它判定（`laji-context` 的 revision/省略逻辑、`laji-runtime` 的摘要跳过）
/// 使用的同一组标记。
pub fn is_synthetic_user_message(content: &str) -> bool {
    let head = content.trim_start();
    SYNTHETIC_USER_MESSAGE_PREFIXES
        .iter()
        .any(|prefix| head.starts_with(prefix.trim_end_matches('\n')))
}

#[cfg(test)]
mod tests {
    use super::{
        is_synthetic_user_message, DYNAMIC_CONTEXT_PREFIX, RECITATION_PREFIX, SUMMARY_MARKER,
    };

    #[test]
    fn detects_compaction_summary_with_body() {
        // 真实形态：marker 行 + 任务 + 五段摘要。
        let msg = format!("{SUMMARY_MARKER} compaction_id=92c2e6c6c38a2bd7\n\n## Original task\n…");
        assert!(is_synthetic_user_message(&msg));
    }

    #[test]
    fn detects_context_and_recitation_envelopes() {
        assert!(is_synthetic_user_message(&format!(
            "{DYNAMIC_CONTEXT_PREFIX}repo map …"
        )));
        assert!(is_synthetic_user_message(&format!(
            "{RECITATION_PREFIX}- todo: 补测试"
        )));
    }

    #[test]
    fn tolerates_leading_blank_lines() {
        assert!(is_synthetic_user_message(&format!(
            "\n\n{SUMMARY_MARKER} compaction_id=x"
        )));
    }

    #[test]
    fn keeps_real_user_speech() {
        for text in [
            "记住：以后都用 rg 搜代码",
            "为什么这里没有是正常的？",
            "帮我改下 [Context] 的写法", // 不是前缀位置，不算合成消息
            "",
        ] {
            assert!(!is_synthetic_user_message(text), "unexpected hit: {text:?}");
        }
    }
}
