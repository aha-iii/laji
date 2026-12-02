//! DeepSeek V3.2 内部工具调用标记（DSML）泄漏进正文时的识别与剥离。
//!
//! 背景：当请求 `tools` 为空（或通道不可用）时，deepseek-chat 会把想调的
//! 工具按训练时的内部格式写进 `content`，形如：
//!
//! ```text
//! <｜｜DSML｜｜ calls>
//! <｜｜DSML｜｜ invoke name="builtin__read_file">
//! <｜｜DSML｜｜ parameter name="path" string="true">probe/a.md</｜｜DSML｜｜ parameter>
//! </｜｜DSML｜｜ invoke>
//! </｜｜DSML｜｜ calls>
//! ```
//!
//! 全角 `｜`（U+FF5C）是 DeepSeek 特殊 token 的边界符。daemon 的兜底解析
//! （laji-model `content_tool_calls`）据此把调用提升为真实 `ModelToolCall`；
//! 历史回放侧用 [`strip_dsml_blocks`] 防止残留格式污染后续轮次。

/// DSML 标记 token（不含尖括号与关键字）。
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

fn open_tag(keyword: &str) -> String {
    format!("<{DSML_TOKEN} {keyword}")
}

fn close_tag(keyword: &str) -> String {
    format!("</{DSML_TOKEN} {keyword}>")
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
    let invoke_open = open_tag("invoke");
    let invoke_close = close_tag("invoke");
    let param_open = open_tag("parameter");
    let param_close = close_tag("parameter");

    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some(rel) = text[cursor..].find(&invoke_open) {
        let start = cursor + rel;
        let gt = match text[start..].find('>') {
            Some(p) => start + p,
            None => break,
        };
        let open_segment = &text[start..gt];
        let Some(name) = read_attr(open_segment, "name") else {
            cursor = gt + 1;
            continue;
        };
        let body_start = gt + 1;
        let (body_end, span_end) = match text[body_start..].find(&invoke_close) {
            Some(p) => {
                let close = body_start + p;
                (close, close + invoke_close.len())
            }
            // 截断：开标签没有闭合，内容延伸到文末。
            None => (text.len(), text.len()),
        };
        let body = &text[body_start..body_end];

        let mut params = Vec::new();
        let mut pc = 0;
        while let Some(rel) = body[pc..].find(&param_open) {
            let pstart = pc + rel;
            let pgt = match body[pstart..].find('>') {
                Some(p) => pstart + p,
                None => break,
            };
            let pseg = &body[pstart..pgt];
            let Some(pname) = read_attr(pseg, "name") else {
                pc = pgt + 1;
                continue;
            };
            let rest_start = pgt + 1;
            let rest = &body[rest_start..];
            let (value, next_abs) = match rest.find(&param_close) {
                Some(p) => (rest[..p].to_string(), rest_start + p + param_close.len()),
                None => (rest.to_string(), body.len()),
            };
            let is_string = match read_attr(pseg, "string") {
                Some(v) => v.trim().eq_ignore_ascii_case("true"),
                // 缺失属性：像 JSON 就当结构化，否则按字面文本。
                None => serde_json::from_str::<serde_json::Value>(value.trim()).is_err(),
            };
            params.push(DsmlParam {
                name: pname,
                is_string,
                value,
            });
            pc = next_abs;
        }

        out.push(DsmlInvoke {
            name,
            params,
            span: (start, span_end),
        });
        cursor = span_end;
    }
    out
}

/// 剥离正文中的所有 DSML 内容（invoke 块连参数值一起删除，残余孤儿标签逐个移除）。
pub fn strip_dsml_blocks(text: &str) -> String {
    if !text.contains(DSML_TOKEN) {
        return text.to_string();
    }
    let mut spans: Vec<(usize, usize)> = find_dsml_invokes(text)
        .into_iter()
        .map(|inv| inv.span)
        .collect();
    // 孤儿标签（没有配对 invoke 的 calls 包装、开闭标记等）也移除。
    let bytes = text.as_bytes();
    let mut search = 0;
    while let Some(rel) = text[search..].find(DSML_TOKEN) {
        let tok = search + rel;
        // 回溯找 '<'：中间只允许一个可选的 '/'。
        let Some(lt) = text[..tok].rfind('<') else {
            search = tok + DSML_TOKEN.len();
            continue;
        };
        let between = &text[lt + 1..tok];
        if !between.is_empty() && between != "/" {
            search = tok + DSML_TOKEN.len();
            continue;
        }
        let gt = match text[tok..].find('>') {
            Some(p) => tok + p,
            None => text.len(),
        };
        spans.push((lt, gt + 1));
        search = gt + 1;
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

    /// 标记的完整区间 `(标签起点, 终点)`；无 `>` 说明标签未闭合，返回 `None`。
    fn tag_bounds(&self, tok: usize) -> Option<(usize, usize)> {
        let lt = self.tag_start(tok);
        let gt = self.pending[tok..].find('>')?;
        Some((lt, tok + gt + 1))
    }

    /// `tok` 之前那个属于同一标签的 `<`：中间只允许一个可选的 `/`。
    fn tag_start(&self, tok: usize) -> usize {
        let Some(lt) = self.pending[..tok].rfind('<') else {
            return tok;
        };
        let between = &self.pending[lt + 1..tok];
        if between.is_empty() || between == "/" {
            lt
        } else {
            tok
        }
    }

    /// 末尾处于「`<` 之后还没出现 `>`」状态时的起点。
    /// 必须压住不发的尾巴起点：从该下标到文末都可能是标记的一部分。
    ///
    /// 三种情况：结尾恰好是 `<` + 标记的前缀（分片切在标记内部）、最后一段标记的
    /// 开标签还没闭合或 `invoke` 块没收尾（块内实参不能漏给 UI）、末尾 `<` 之后
    /// 还没出现 `>`。返回 `None` 表示整段都可以交给剥离器。
    fn hold_start(&self) -> Option<usize> {
        let open = format!("<{DSML_TOKEN}");
        let max = open.len().min(self.pending.len());
        for k in (1..=max).rev() {
            // 按字节回溯：`k` 落在多字节字符（全角 `｜`）内部时既切不出前缀，
            // 切点也不是字符边界（会让 `drain`/切片 panic）。
            if !open.is_char_boundary(k) {
                continue;
            }
            if self.pending.ends_with(&open[..k]) {
                return Some(self.pending.len() - k);
            }
        }
        if let Some(tok) = self.pending.rfind(DSML_TOKEN) {
            if self.tag_bounds(tok).is_none() {
                return Some(self.tag_start(tok));
            }
            let opens = self.pending.matches(&open_tag("invoke")).count();
            let closes = self.pending.matches(&close_tag("invoke")).count();
            if opens > closes {
                return self.pending.rfind(&open_tag("invoke"));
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
}
