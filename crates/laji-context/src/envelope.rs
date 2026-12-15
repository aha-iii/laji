//! Prompt envelope：static（可 prompt cache）与 dynamic（随 Run 变化）分离。
//!
//! 新上下文放在继承历史之后。续聊命中同一份 `[Context]` 时保留旧位置，
//! 工具调用继续在已有前缀之后追加。
//!
//! # 三段式：static / dynamic / recitation
//!
//! [`PromptEnvelope`] 有三条通道，落位与生命周期**各不相同**，不能合并：
//!
//! | 段 | 落位 | 变化频率 | 进 prompt cache 前缀 |
//! |---|---|---|---|
//! | `static_text` | `system` | 每 Run 一次 | ✅ |
//! | `dynamic_text` | 新 Run 的用户消息附近 | 每 Run 构造一次 | 同一 Run 内原位重发 |
//! | `recitation_text` | **消息序列末尾**（`[Task state]`） | 每轮都发 | ❌（也正因此不会打断前缀） |
//!
//! recitation 单列一条通道的原因（Manus recitation 的同一判据）：这类
//! 「不知道它下一步就会做错」的状态，贴在**末尾**既吃近因优势，又因为它在 KV 前缀
//! 之外，每轮变化都不会让上游 cache 失效。

use laji_core::{ChatMessage, Role};

/// context user 消息的固定前缀。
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

/// 把 `[Context]` 正文切成「叶块」：空行分段，段落内再在未缩进 `- ` 行与 `# ` 标题行处切开。
///
/// 叶块是复用的最小单元：一条记忆是一行 bullet，一条变化只影响它自己所在的叶块，
/// 其余叶块继续原位生效（见 `engine.rs` 的 append-only 链）。
pub fn context_blocks(body: &str) -> Vec<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut cur: Vec<&str> = Vec::new();
    let flush = |cur: &mut Vec<&str>, blocks: &mut Vec<String>| {
        if !cur.is_empty() {
            let text = cur.join("\n").trim_end().to_string();
            if !text.is_empty() {
                blocks.push(text);
            }
            cur.clear();
        }
    };
    for line in body.lines() {
        let starts_block = line.starts_with("- ") || line.starts_with("# ") || line.trim().is_empty();
        if starts_block {
            flush(&mut cur, &mut blocks);
            if line.trim().is_empty() {
                continue;
            }
        }
        cur.push(line);
    }
    flush(&mut cur, &mut blocks);
    blocks
}

/// Iterate lines with their block syntax suppressed inside Markdown code fences.
fn markdown_lines(body: &str) -> impl Iterator<Item = (&str, bool)> {
    let mut fence: Option<(char, usize)> = None;
    body.lines().map(move |line| {
        let text = line.trim_start_matches(' ');
        let indent = line.len() - text.len();
        let delimiter = text.chars().next().filter(|c| matches!(c, '`' | '~'));
        let run = delimiter.map_or(0, |ch| text.chars().take_while(|c| *c == ch).count());
        let outside = fence.is_none();
        if indent <= 3 && run >= 3 {
            if let Some((ch, len)) = fence {
                if delimiter == Some(ch) && run >= len && text[run..].trim().is_empty() {
                    fence = None;
                }
            } else {
                fence = delimiter.map(|ch| (ch, run));
            }
            return (line, false);
        }
        (line, outside)
    })
}

/// Return top-level sections while treating fenced attachments as opaque content.
pub fn context_sections(body: &str) -> Vec<(String, String)> {
    let mut sections = Vec::new();
    let mut header = "";
    let mut lines = Vec::new();
    for (line, outside) in markdown_lines(body) {
        if outside && line.starts_with("# ") {
            if !header.is_empty() || !lines.is_empty() {
                sections.push((header.to_string(), lines.join("\n").trim_matches('\n').to_string()));
            }
            header = line;
            lines.clear();
        } else {
            lines.push(line);
        }
    }
    if !header.is_empty() || !lines.is_empty() {
        sections.push((header.to_string(), lines.join("\n").trim_matches('\n').to_string()));
    }
    sections
}

fn section_text(header: &str, text: &str) -> String {
    match (header.is_empty(), text.is_empty()) {
        (true, _) => text.to_string(),
        (false, true) => header.to_string(),
        _ => format!("{header}\n\n{text}"),
    }
}

fn atomic_section(header: &str) -> bool {
    is_revocable_header(header)
        || header == crate::memory::GLOBAL_MEMORY_HEADER
        || header.starts_with("# Memory fact ")
        || header.starts_with("# mens0 episode ")
}

pub fn context_reuse_blocks(body: &str) -> Vec<String> {
    context_sections(body).into_iter().flat_map(|(header, text)| {
        if atomic_section(&header) {
            vec![section_text(&header, &text)]
        } else {
            context_blocks(&text)
        }
    }).collect()
}

pub(crate) fn fit_memory_sections(body: &str, mut remaining: usize) -> String {
    let mut parts = Vec::new();
    for (header, text) in context_sections(body) {
        let section = section_text(&header, &text);
        let needed = section.chars().count() + if parts.is_empty() { 0 } else { 2 };
        if needed <= remaining {
            parts.push(section);
            remaining -= needed;
        }
    }
    parts.join("\n\n")
}

/// Identify historical context sections originating from memory retrieval.
pub fn is_memory_context_header(header: &str) -> bool {
    header == "# Memory"
        || header == crate::memory::GLOBAL_MEMORY_HEADER
        || header.starts_with("# Memory (")
        || header.starts_with("# Memory fact ")
        || header == "# mens0"
        || header.starts_with("# mens0 ")
}

/// 从 `[Context]` 正文里删掉指定标题的节（撤销路径；允许因此重建缓存）。
/// 标题行为空串的前言节不受撤销影响，原样保留；**存留节必须连同标题行一起原样保留**
///（标题丢了，节下条目变孤儿，下一轮节级对比与缓存前缀全断）。
pub fn drop_sections(body: &str, revoked_headers: &[String]) -> String {
    context_sections(body)
        .into_iter()
        .filter(|(header, _)| !revoked_headers.contains(header))
        .map(|(header, text)| section_text(&header, &text))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// 该节头是否来自**用户显式来源**（附件 / @引用 / 参考目录 / 选区）。
/// 只有这类节从新 envelope 消失才算撤销，可以改写历史；工程面固定节（MCP、
/// Environment、mens0 召回…）在零工具面或召回缺席时不注入，缺席 ≠ 撤销——
/// 实测意图路由切面后逐轮误删全部节头，命中率从 97% 掉到 51%。
pub fn is_revocable_header(header: &str) -> bool {
    header.starts_with("# @Code `")
        || header.starts_with("# @symbol `")
        || header.starts_with("# Folder: `")
        || header == "# Code selected in the editor"
        || header == "# User-attached files"
        || header.starts_with("# User-attached files: ")
}

/// 从叶块首行提取 mens0 稳定标签：`m0:` + 恰好 8 位 hex。
/// 标签由 mens0 侧写进条目行，历史里的旧版本因此可被定位——这是条目级
/// 替换（而非尾部追加）的前提。
pub fn recalled_tag(line: &str) -> Option<String> {
    let idx = line.find("m0:")?;
    let hex: String = line[idx + 3..]
        .chars()
        .take_while(|c| c.is_ascii_hexdigit())
        .collect();
    if hex.len() == 8 {
        Some(hex)
    } else {
        None
    }
}

fn recalled_anchor(line: &str) -> Option<String> {
    let tag = recalled_tag(line)?;
    let field = if line.starts_with("### m0:") {
        "episode"
    } else if line.starts_with("- outcome: m0:") {
        "outcome"
    } else if line.starts_with("- files: m0:") {
        "files"
    } else if line.starts_with("- [") && line.split_once(']')?.0.contains("·m0:") {
        return Some(tag);
    } else {
        return None;
    };
    Some(format!("{field}:{tag}"))
}

fn recalled_ranges(body: &str) -> Vec<(String, std::ops::Range<usize>)> {
    let lines: Vec<_> = markdown_lines(body).collect();
    let mut ranges = Vec::new();
    let mut mens0 = false;
    let mut i = 0;
    while i < lines.len() {
        let (line, outside) = lines[i];
        if outside && line.starts_with("# ") {
            mens0 = line == "# mens0" || line.starts_with("# mens0 (");
        }
        if let Some(tag) = (mens0 && outside).then(|| recalled_anchor(line)).flatten() {
            let mut end = i + 1;
            while let Some((next, outside)) = lines.get(end) {
                if *outside && (next.is_empty() || next.starts_with("- ") || next.starts_with('#')) {
                    break;
                }
                end += 1;
            }
            ranges.push((tag, i..end));
            i = end;
        } else {
            i += 1;
        }
    }
    ranges
}

/// Match legacy recall entries by ID and episode field.
pub fn tagged_recalled_blocks(body: &str) -> Vec<(String, String)> {
    let lines: Vec<_> = body.lines().collect();
    recalled_ranges(body)
        .into_iter()
        .map(|(tag, range)| (tag, lines[range].join("\n")))
        .collect()
}

/// Replace changed legacy entries in place, leaving other sections untouched.
pub fn supersede_recalled_blocks(body: &str, fresh: &[(String, String)]) -> Option<String> {
    let replacements: std::collections::HashMap<_, _> =
        fresh.iter().map(|(tag, block)| (tag.as_str(), block.as_str())).collect();
    let mut out: Vec<_> = body.lines().collect();
    let mut changed = false;
    for (tag, range) in recalled_ranges(body).into_iter().rev() {
        if let Some(&replacement) = replacements.get(tag.as_str()) {
            if out[range.clone()].join("\n") != replacement {
                out.splice(range, replacement.lines());
                changed = true;
            }
        }
    }
    changed.then(|| out.join("\n"))
}

/// Append newly recalled content. The continuation path reconciles revoked or changed sources
/// before calculating the delta. Query-specific omission does not revoke a retrieved fact.
pub fn context_delta(prev_blocks: &[String], new_body: &str) -> Option<String> {
    let seen: std::collections::HashSet<&String> = prev_blocks.iter().collect();
    let mut out: Vec<String> = Vec::new();
    for (header, section) in context_sections(new_body) {
        if atomic_section(&header) {
            let block = section_text(&header, &section);
            if !seen.contains(&block) {
                out.push(block);
            }
            continue;
        }
        let fresh: Vec<String> = context_blocks(&section)
            .into_iter()
            .filter(|block| !seen.contains(block))
            .collect();
        if fresh.is_empty() {
            continue;
        }
        if !header.is_empty() {
            out.push(header);
        }
        out.extend(fresh);
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join("\n\n"))
    }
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

    #[test]
    fn drop_sections_keeps_surviving_headers() {
        let body = "# A\n\n- a1\n\n# B\n\n- b1\n\n- b2\n\ntail";
        let out = drop_sections(body, &["# A".to_string()]);
        assert!(out.contains("# B"), "存留节必须保留标题行: {out}");
        assert!(out.contains("- b1"));
        assert!(!out.contains("# A"));
        assert!(!out.contains("- a1"), "被撤节的条目应随节头一起删，孤儿条目才是历史 bug");
    }

    #[test]
    fn only_explicit_sources_are_revocable() {
        assert!(is_revocable_header("# @Code `src/lib.rs:1-20`"));
        assert!(is_revocable_header("# @symbol `foo`"));
        assert!(is_revocable_header("# Folder: `docs/`"));
        assert!(is_revocable_header("# Code selected in the editor"));
        assert!(is_revocable_header("# User-attached files"));
        // 固定节/召回节缺席不等于撤销：切面、召回缺席都靠这里挡住。
        assert!(!is_revocable_header("# Managing MCP servers"));
        assert!(!is_revocable_header("# mens0 (semantic + episodic + procedural hints)"));
        assert!(!is_revocable_header("# Environment"));
        assert!(!is_revocable_header("# Git working tree"));
    }

    #[test]
    fn recalled_tag_extracts_eight_hex() {
        assert_eq!(
            recalled_tag("- [verified·m0:a1b2c3d4] fact"),
            Some("a1b2c3d4".to_string())
        );
        assert_eq!(recalled_tag("### m0:deadbeef title"), Some("deadbeef".to_string()));
        // 非 8 位 hex / 无标签 → None，普通工程节不受影响。
        assert_eq!(recalled_tag("- [verified·m0:short] fact"), None);
        assert_eq!(recalled_tag("- plain bullet"), None);
        assert_eq!(recalled_tag("# Managing MCP servers"), None);
    }

    #[test]
    fn tagged_spans_cover_episode_continuation() {
        let body = "# mens0\n\n## Episodic (past tasks)\n### m0:a1b2c3d4 task\n- outcome: m0:a1b2c3d4 ok\n- files: m0:a1b2c3d4 a.rs\n\n## Next\n\n- tail";
        let spans = tagged_recalled_blocks(body);
        assert_eq!(spans.len(), 3, "outcome/files 行各有自己的标签块: {spans:?}");
        assert_eq!(spans[0].0, "episode:a1b2c3d4");
        assert_eq!(spans[0].1, "### m0:a1b2c3d4 task");
        assert_eq!(spans[1].1, "- outcome: m0:a1b2c3d4 ok");
    }

    #[test]
    fn supersede_replaces_updated_entry_in_place() {
        let body = "# mens0\n\n## Semantic\n\n- [tentative·m0:a1b2c3d4] old fact\n- [tentative·m0:11223344] other fact\n";
        let fresh = vec![(
            "a1b2c3d4".to_string(),
            "- [verified·m0:a1b2c3d4] new fact".to_string(),
        )];
        let out = supersede_recalled_blocks(body, &fresh).unwrap();
        assert!(out.contains("- [verified·m0:a1b2c3d4] new fact"));
        assert!(!out.contains("old fact"));
        assert!(out.contains("- [tentative·m0:11223344] other fact"), "未变化的同批条目不动");
        assert!(out.contains("# mens0"), "节头与顺序保持");
        // 替换后的文本在历史里已是新版本：再扫一遍应命中已见、无变化。
        assert!(supersede_recalled_blocks(&out, &fresh).is_none());
        // 无标签的历史正文不动。
        assert!(supersede_recalled_blocks("# mens0\n\n- no tags here", &fresh).is_none());
    }
}
