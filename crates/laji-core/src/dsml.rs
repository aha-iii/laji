//! DeepSeek V3.2 内部工具调用标记（DSML）泄漏进正文时的识别与剥离。
//!
//! 背景：当请求 `tools` 为空（或通道不可用）时，deepseek-chat 会把想调的
//! 工具按训练时的内部格式写进 `content`，常见变体包括双全角竖线、单全角竖线、
//! 以及 ASCII 竖线加空格，形如：
//!
//! ```text
//! <｜｜DSML｜｜ calls>
//! <｜DSML｜invoke name="builtin__read_file">
//! < | DSML | parameter name="path" string="true">probe/a.md</ | DSML | parameter>
//! </｜DSML｜invoke>
//! </｜｜DSML｜｜ calls>
//! ```
//!
//! 全角 `｜`（U+FF5C）或 ASCII `|` 是 DeepSeek 特殊 token 的边界符。daemon 的兜底解析
//! （laji-model `content_tool_calls`）据此把调用提升为真实 `ModelToolCall`；
//! 历史回放侧用 [`strip_dsml_blocks`] 防止残留格式污染后续轮次。

/// 经典双全角竖线 DSML 标记 token（保留向后兼容；识别与过滤已覆盖单/双全角 `｜` 及 ASCII `|` 变体）。
/// 展示侧另有 [`DsmlStreamFilter`]：逐 delta 过滤，跨分片安全。
pub const DSML_TOKEN: &str = "\u{FF5C}\u{FF5C}DSML\u{FF5C}\u{FF5C}";

/// 一个从正文中识别出的 DSML `<invoke>` 块。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsmlInvoke {
    /// `name="..."` 属性（原样，未做 wire→internal 映射）。
    pub name: String,
    /// 依序出现的 `<parameter>` 子块。
    pub params: Vec<DsmlParam>,
    /// 在原文中的占用区间 `[start, end)`（含开闭标签；截断时到文末）。
    pub span: (usize, usize),
}

/// `<parameter name="x" string="true|false">value</parameter>`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsmlParam {
    pub name: String,
    /// `string="true"` = 字面文本；`"false"` = 结构化 JSON；缺失时按值形态猜测。
    pub is_string: bool,
    /// 标签间原始文本（未做任何转义还原）。
    pub value: String,
}

fn is_pipe(ch: char) -> bool {
    ch == '|' || ch == '\u{FF5C}'
}

fn is_tag_ws(ch: char) -> bool {
    matches!(ch, ' ' | '\t')
}

#[derive(Debug, Clone, Copy)]
struct DsmlTag<'a> {
    start: usize,
    end: usize,
    closed: bool,
    is_close: bool,
    keyword: &'a str,
    attrs: &'a str,
}

/// 在 `"DSML"` 之前向回匹配 `< [ws*] ['/' ws*] pipe+ [ws*]`，返回 `(lt_pos, is_close)`。
fn parse_dsml_prefix_before(prefix: &str) -> Option<(usize, bool)> {
    let mut it = prefix.char_indices().rev().peekable();
    while let Some(&(_, ch)) = it.peek() {
        if is_tag_ws(ch) {
            it.next();
        } else {
            break;
        }
    }
    let mut pipes = 0usize;
    while let Some(&(_, ch)) = it.peek() {
        if is_pipe(ch) {
            pipes += 1;
            it.next();
        } else {
            break;
        }
    }
    if pipes == 0 {
        return None;
    }
    while let Some(&(_, ch)) = it.peek() {
        if is_tag_ws(ch) {
            it.next();
        } else {
            break;
        }
    }
    let mut is_close = false;
    if let Some(&(_, '/')) = it.peek() {
        is_close = true;
        it.next();
        while let Some(&(_, ch)) = it.peek() {
            if is_tag_ws(ch) {
                it.next();
            } else {
                break;
            }
        }
    }
    match it.next() {
        Some((lt_pos, '<')) => Some((lt_pos, is_close)),
        _ => None,
    }
}

/// 扫描文本中的所有 DSML 标签（兼容单/双全角 `｜` 与 ASCII `|`，以及任意可选空格）。
fn scan_dsml_tags(text: &str) -> Vec<DsmlTag<'_>> {
    if !text.contains("DSML") {
        return Vec::new();
    }
    let mut tags = Vec::new();
    let mut search = 0;
    while let Some(rel) = text[search..].find("DSML") {
        let dsml_pos = search + rel;
        let Some((start, is_close)) = parse_dsml_prefix_before(&text[..dsml_pos]) else {
            search = dsml_pos + 4;
            continue;
        };
        if start < search {
            search = dsml_pos + 4;
            continue;
        }
        let after = &text[dsml_pos + 4..];
        let mut it = after.char_indices().peekable();
        while let Some(&(_, ch)) = it.peek() {
            if is_tag_ws(ch) {
                it.next();
            } else {
                break;
            }
        }
        let mut pipes = 0usize;
        while let Some(&(_, ch)) = it.peek() {
            if is_pipe(ch) {
                pipes += 1;
                it.next();
            } else {
                break;
            }
        }
        if pipes == 0 {
            search = dsml_pos + 4;
            continue;
        }
        while let Some(&(_, ch)) = it.peek() {
            if is_tag_ws(ch) {
                it.next();
            } else {
                break;
            }
        }
        let kw_start_rel = it.peek().map(|&(idx, _)| idx).unwrap_or(after.len());
        while let Some(&(_, ch)) = it.peek() {
            if ch.is_ascii_alphanumeric() || ch == '_' {
                it.next();
            } else {
                break;
            }
        }
        let kw_end_rel = it.peek().map(|&(idx, _)| idx).unwrap_or(after.len());
        let kw_start = dsml_pos + 4 + kw_start_rel;
        let kw_end = dsml_pos + 4 + kw_end_rel;
        let keyword = &text[kw_start..kw_end];

        let rest = &text[kw_end..];
        let mut in_quote = false;
        let mut gt_rel = None;
        for (idx, ch) in rest.char_indices() {
            if ch == '"' {
                in_quote = !in_quote;
            } else if ch == '>' && !in_quote {
                gt_rel = Some(idx);
                break;
            }
        }
        let (end, closed, attrs) = match gt_rel {
            Some(p) => (kw_end + p + 1, true, &rest[..p]),
            None => (text.len(), false, rest),
        };
        tags.push(DsmlTag {
            start,
            end,
            closed,
            is_close,
            keyword,
            attrs,
        });
        search = end;
    }
    tags
}

/// 文本中是否包含任意形态的 DSML 标记（单/双全角 `｜` 或 ASCII `|`、有无空格均识别）。
pub fn contains_dsml_marker(text: &str) -> bool {
    !scan_dsml_tags(text).is_empty()
}

/// 在标签片段（开标签内、`>` 之前）里读取 `attr="value"`。
fn read_attr(segment: &str, attr: &str) -> Option<String> {
    let needle = format!("{attr}=\"");
    let pos = segment.find(&needle)? + needle.len();
    let rest = &segment[pos..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// 扫描正文中所有完整（或文末截断）的 `<invoke>` 块。
pub fn find_dsml_invokes(text: &str) -> Vec<DsmlInvoke> {
    let tags = scan_dsml_tags(text);
    find_dsml_invokes_from_tags(text, &tags)
}

fn find_dsml_invokes_from_tags(text: &str, tags: &[DsmlTag<'_>]) -> Vec<DsmlInvoke> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < tags.len() {
        let tag = tags[i];
        if tag.is_close || tag.keyword != "invoke" || !tag.closed {
            i += 1;
            continue;
        }
        let Some(name) = read_attr(tag.attrs, "name") else {
            i += 1;
            continue;
        };
        // 寻找配对的 `</... invoke>`；截断时延伸到文末。
        let mut close_idx = None;
        for (j, t) in tags.iter().enumerate().skip(i + 1) {
            if t.is_close && t.keyword == "invoke" {
                close_idx = Some(j);
                break;
            }
        }
        let (body_end, span_end, next_i) = match close_idx {
            Some(j) => (tags[j].start, tags[j].end, j + 1),
            None => (text.len(), text.len(), tags.len()),
        };
        let inner_end = close_idx.unwrap_or(tags.len());

        let mut params = Vec::new();
        let mut k = i + 1;
        while k < inner_end {
            let ptag = tags[k];
            if ptag.is_close || ptag.keyword != "parameter" || !ptag.closed {
                k += 1;
                continue;
            }
            let Some(pname) = read_attr(ptag.attrs, "name") else {
                k += 1;
                continue;
            };
            let mut pclose_idx = None;
            for (m, t) in tags.iter().enumerate().take(inner_end).skip(k + 1) {
                if t.is_close && t.keyword == "parameter" {
                    pclose_idx = Some(m);
                    break;
                }
            }
            let (val_end, next_k) = match pclose_idx {
                Some(m) => (tags[m].start, m + 1),
                None => (body_end, inner_end),
            };
            let value = text[ptag.end..val_end].to_string();
            let is_string = match read_attr(ptag.attrs, "string") {
                Some(v) => v.trim().eq_ignore_ascii_case("true"),
                // 缺失属性：像 JSON 就当结构化，否则按字面文本。
                None => serde_json::from_str::<serde_json::Value>(value.trim()).is_err(),
            };
            params.push(DsmlParam {
                name: pname,
                is_string,
                value,
            });
            k = next_k;
        }

        out.push(DsmlInvoke {
            name,
            params,
            span: (tag.start, span_end),
        });
        i = next_i;
    }
    out
}

/// 剥离正文中的所有 DSML 内容（invoke 块连参数值一起删除，残余孤儿标签逐个移除）。
pub fn strip_dsml_blocks(text: &str) -> String {
    let tags = scan_dsml_tags(text);
    if tags.is_empty() {
        return text.to_string();
    }
    let mut spans: Vec<(usize, usize)> = find_dsml_invokes_from_tags(text, &tags)
        .into_iter()
        .map(|inv| inv.span)
        .collect();
    // 孤儿标签（没有配对 invoke 的 calls / function_calls 包装、开闭标记等）也移除。
    for tag in &tags {
        spans.push((tag.start, tag.end));
    }
    spans.sort_unstable();
    // 合并重叠区间：invoke 大区间必须压过其内部孤儿标签的小区间。
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (start, end) in spans {
        match merged.last_mut() {
            Some((_, prev_end)) if start <= *prev_end => {
                *prev_end = (*prev_end).max(end);
            }
            _ => merged.push((start, end)),
        }
    }

    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (start, end) in merged {
        out.push_str(&text[last..start]);
        last = end.min(bytes.len());
    }
    out.push_str(&text[last..]);
    collapse_blank_lines(&out)
}

/// 剥离后收敛 3+ 连续换行，避免残留空洞。
fn collapse_blank_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut newline_run = 0usize;
    for ch in s.chars() {
        if ch == '\n' {
            newline_run += 1;
            if newline_run > 2 {
                continue;
            }
        } else {
            newline_run = 0;
        }
        out.push(ch);
    }
    out
}

/// 流式增量过滤器：跨分片安全地移除 DSML 标记。
///
/// 推理正文（reasoning_content）逐 delta 到达，标记常横跨分片，逐片调用
/// [`strip_dsml_blocks`] 会把半截标记当正文显示出去。这里持待定缓冲：确认
/// 「不是标记」或「标记已闭合」才放行；只影响展示，调用方仍持有原文。
#[derive(Debug, Default)]
pub struct DsmlStreamFilter {
    pending: String,
}

impl DsmlStreamFilter {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂入一个增量，返回当下可以展示的正文（可能为空）。
    pub fn push(&mut self, chunk: &str) -> String {
        self.pending.push_str(chunk);
        self.drain(false)
    }

    /// 流结束：放行剩余正文，丢弃未闭合的标记残留。
    pub fn finish(&mut self) -> String {
        self.drain(true)
    }

    fn drain(&mut self, eof: bool) -> String {
        // 流末没有「未来分片」了，整段交给 [`strip_dsml_blocks`]（含截断块）；流中则把尾部
        // 可能正在起步的标记前缀留住，等下一片才能定论。块内实参因此不会被展示出去。
        let split = if eof {
            self.pending.len()
        } else {
            self.hold_start().unwrap_or(self.pending.len())
        };
        let out = strip_dsml_blocks(&self.pending[..split]);
        self.pending.drain(..split);
        out
    }

    /// 必须压住不发的尾巴起点：从该下标到文末都可能是标记的一部分。
    ///
    /// 三种情况：存在未闭合的 `invoke` 块（块内实参不能漏给 UI）、最后一个 DSML 标签
    /// 还没收到 `>`、末尾 `<` 之后还没出现 `>`（含分片切在任意单/双竖线 DSML 标记内部）。
    /// 返回 `None` 表示整段都可以交给剥离器。
    fn hold_start(&self) -> Option<usize> {
        let tags = scan_dsml_tags(&self.pending);
        if !tags.is_empty() {
            let mut open_invokes: Vec<usize> = Vec::new();
            for tag in &tags {
                if tag.keyword == "invoke" {
                    if tag.is_close {
                        open_invokes.pop();
                    } else {
                        open_invokes.push(tag.start);
                    }
                }
            }
            if let Some(&start) = open_invokes.first() {
                return Some(start);
            }
            if let Some(last) = tags.last() {
                if !last.closed {
                    return Some(last.start);
                }
            }
        }
        self.partial_tag_start()
    }

    fn partial_tag_start(&self) -> Option<usize> {
        let lt = self.pending.rfind('<')?;
        if self.pending[lt..].contains('>') {
            return None;
        }
        Some(lt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const READ: &str = "<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"builtin__read_file\">\n<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">probe/a.md</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";

    #[test]
    fn finds_invoke_with_string_param() {
        let inv = &find_dsml_invokes(READ)[0];
        assert_eq!(inv.name, "builtin__read_file");
        assert_eq!(inv.params[0].name, "path");
        assert!(inv.params[0].is_string);
        assert_eq!(inv.params[0].value, "probe/a.md");
    }

    #[test]
    fn parses_structured_json_param() {
        let text = "<｜｜DSML｜｜ invoke name=\"builtin:ask_questions\">\n<｜｜DSML｜｜ parameter name=\"questions\" string=\"false\">[{\"q\":1}]</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>";
        let inv = &find_dsml_invokes(text)[0];
        assert_eq!(inv.name, "builtin:ask_questions");
        assert!(!inv.params[0].is_string);
        assert_eq!(inv.params[0].value, "[{\"q\":1}]");
    }

    #[test]
    fn guesses_json_when_string_attr_missing() {
        let text = "<｜｜DSML｜｜ invoke name=\"t\"><｜｜DSML｜｜ parameter name=\"p\">{\"a\":1}</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>";
        let inv = &find_dsml_invokes(text)[0];
        assert!(!inv.params[0].is_string);
    }

    #[test]
    fn finds_multiple_invokes_and_reports_spans() {
        let text = format!("prose\n{READ}\ntail\n{READ}");
        let invs = find_dsml_invokes(&text);
        assert_eq!(invs.len(), 2);
        assert!(invs[0].span.1 <= invs[1].span.0);
    }

    #[test]
    fn truncated_invoke_extends_to_end() {
        let text = "before\n<｜｜DSML｜｜ invoke name=\"builtin__read_file\">\n<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">a.md";
        let invs = find_dsml_invokes(text);
        assert_eq!(invs.len(), 1);
        assert_eq!(invs[0].span.1, text.len());
    }

    #[test]
    fn strip_removes_blocks_and_keeps_prose() {
        let text = format!("Step 5 — read it back.\n{READ}\nAll done.");
        let stripped = strip_dsml_blocks(&text);
        assert!(stripped.contains("Step 5 — read it back."));
        assert!(stripped.contains("All done."));
        assert!(!stripped.contains("DSML"));
        assert!(!stripped.contains("probe/a.md"));
    }

    #[test]
    fn strip_removes_orphan_wrapper_tags() {
        let text = "<｜｜DSML｜｜ calls>\nhello</｜｜DSML｜｜ calls> world";
        assert_eq!(strip_dsml_blocks(text), "\nhello world");
    }

    #[test]
    fn strip_is_noop_without_token() {
        assert_eq!(strip_dsml_blocks("plain text"), "plain text");
    }

    #[test]
    fn strip_handles_truncated_invoke() {
        let text = "before\n<｜｜DSML｜｜ invoke name=\"t\">\n<｜｜DSML｜｜ parameter name=\"p\" string=\"true\">leak";
        assert_eq!(strip_dsml_blocks(text), "before\n");
    }

    #[test]
    fn parses_and_strips_single_fullwidth_and_ascii_spaced_variants() {
        let single_fw = "<｜DSML｜function_calls>\n<｜DSML｜invoke name=\"builtin__read_file\">\n<｜DSML｜parameter name=\"path\" string=\"true\">a.rs</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>";
        assert!(contains_dsml_marker(single_fw));
        let invs = find_dsml_invokes(single_fw);
        assert_eq!(invs.len(), 1);
        assert_eq!(invs[0].name, "builtin__read_file");
        assert_eq!(invs[0].params[0].value, "a.rs");
        assert_eq!(strip_dsml_blocks(single_fw).trim(), "");

        let ascii_spaced = "把 curl 输出落到文件。\n< | DSML | calls> < | DSML | invoke name=\"builtin__run_terminal\"> < | DSML | parameter name=\"command\" string=\"true\">curl -s -o rel.json https://example.com</ | DSML | parameter> < | DSML | parameter name=\"intent\" string=\"true\">建 Release</ | DSML | parameter> </ | DSML | invoke> </ | DSML | calls>";
        assert!(contains_dsml_marker(ascii_spaced));
        let invs2 = find_dsml_invokes(ascii_spaced);
        assert_eq!(invs2.len(), 1);
        assert_eq!(invs2[0].name, "builtin__run_terminal");
        assert_eq!(invs2[0].params.len(), 2);
        assert_eq!(invs2[0].params[0].name, "command");
        assert_eq!(invs2[0].params[0].value, "curl -s -o rel.json https://example.com");
        assert_eq!(invs2[0].params[1].name, "intent");
        assert_eq!(invs2[0].params[1].value, "建 Release");
        assert_eq!(strip_dsml_blocks(ascii_spaced).trim(), "把 curl 输出落到文件。");
    }

    #[test]
    fn prose_mentioning_dsml_is_untouched() {
        let prose = "DeepSeek DSML format uses <tag> and | pipes.";
        assert!(!contains_dsml_marker(prose));
        assert!(find_dsml_invokes(prose).is_empty());
        assert_eq!(strip_dsml_blocks(prose), prose);
    }

    #[test]
    fn stream_filter_handles_spaced_ascii_dsml_split_across_chunks() {
        let full = "说明文字。\n< | DSML | calls> < | DSML | invoke name=\"builtin__run_terminal\"> < | DSML | parameter name=\"command\" string=\"true\">echo hi</ | DSML | parameter> </ | DSML | invoke> </ | DSML | calls>";
        let mut filter = DsmlStreamFilter::new();
        let mut out = String::new();
        let chars: Vec<char> = full.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let end = (i + 3).min(chars.len());
            let piece: String = chars[i..end].iter().collect();
            out.push_str(&filter.push(&piece));
            i = end;
        }
        out.push_str(&filter.finish());
        assert_eq!(out.trim(), "说明文字。");
    }
}
