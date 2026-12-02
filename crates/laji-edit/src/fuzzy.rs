//! hunk 定位：精确匹配失败后的逐级模糊回退。
//!
//! 模型给出的 `old` 文本经常与文件只差在行尾空白、整体缩进或个别字符；
//! 让模型重读文件再来一轮成本高。这里按由严到宽的顺序尝试，**每级都要求唯一命中**，
//! 命中后把使用的策略回传给模型，让它知道自己的 `old` 并不精确。
//!
//! 顺序：精确子串 → 忽略行尾空白 → 忽略统一缩进差 → 行级相似度 ≥ [`SIMILARITY_THRESHOLD`]。
//! 所有模糊策略按**整行窗口**匹配（窗口行数 = `old` 的行数）。
//!
//! 拒绝（[`MatchError::Ambiguous`]）时错误里带上候选位置的**行号 + 原文片段**：模型据此
//! 挑一处补上唯一锚点即可消歧，不必再拿同一个 `old` 反复重试。
//! [`MatchError::to_model_message`] 是给模型看的完整版本，[`Display`] 保持单行简洁。

use similar::TextDiff;

/// 相似度回退的最低 ratio（`similar::TextDiff::ratio`，0.0–1.0）。
/// 低于此值不再视为同一段代码：宁可让模型重读，不能改错地方。
pub const SIMILARITY_THRESHOLD: f32 = 0.9;

/// 相似度回退扫描的文件行数上限；超过时跳过该策略（每个窗口都要做一次 diff，
/// 大文件上代价与收益不成比例，而且大文件里误命中的风险更高）。
pub const MAX_SIMILARITY_LINES: usize = 20_000;

/// 报错里最多列几个候选位置。再多对消歧没有增量价值，只会撑大模型上下文。
pub const MAX_REPORTED_CANDIDATES: usize = 5;

/// 单个候选片段最多渲染几行（超出保留头 [`SNIPPET_HEAD_LINES`] 行 + 尾若干行）。
pub const MAX_SNIPPET_LINES: usize = 8;

/// 片段里单行超过此字符数即截断（防止压缩过的巨型单行撑爆报错）。
const MAX_SNIPPET_LINE_CHARS: usize = 200;

/// 片段行数超限时保留的头部行数（其余额度给尾部）。
const SNIPPET_HEAD_LINES: usize = 4;

/// 一处候选位置，供模型消歧。
#[derive(Debug, Clone, PartialEq)]
pub struct CandidateSite {
    /// 1-based 起始行号。
    pub line: usize,
    /// 该处原文片段（带行号，多行）。
    pub snippet: String,
}

/// 命中 hunk 所用的策略。
#[derive(Debug, Clone, PartialEq)]
pub enum MatchStrategy {
    Exact,
    /// 忽略每行行尾空白（含 `\r`）。
    TrailingWhitespace,
    /// 每个非空行的缩进相差同一前缀；替换文本按同一差值重新缩进。
    /// `shift` 为正表示文件比 `old` 多出的缩进字符数，负表示少。
    Indentation {
        shift: i64,
    },
    /// 行级相似度唯一超过阈值的窗口。
    Similarity {
        ratio: f32,
    },
}

impl MatchStrategy {
    pub fn is_exact(&self) -> bool {
        matches!(self, Self::Exact)
    }

    /// 回传给模型 / 审批者的说明。
    pub fn describe(&self) -> String {
        match self {
            Self::Exact => "exact".into(),
            Self::TrailingWhitespace => "ignored trailing whitespace".into(),
            Self::Indentation { shift } => {
                format!("normalized indentation (file indented {shift:+} chars vs hunk)")
            }
            Self::Similarity { ratio } => format!("similarity {ratio:.2}"),
        }
    }
}

/// 一次定位结果：`content[start..end]` 应被 `replacement` 替换。
#[derive(Debug, Clone, PartialEq)]
pub struct HunkMatch {
    pub start: usize,
    pub end: usize,
    pub replacement: String,
    pub strategy: MatchStrategy,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MatchError {
    /// 任何策略都未命中；`best_ratio` 为相似度扫描的最高值（未扫描为 None），供提示。
    NotFound { best_ratio: Option<f32> },
    /// 某一级策略命中多处，无法确定意图。`sites` 是候选位置（最多
    /// [`MAX_REPORTED_CANDIDATES`] 个），`count` 是真实命中总数。
    Ambiguous {
        count: usize,
        strategy: MatchStrategy,
        sites: Vec<CandidateSite>,
    },
}

impl std::fmt::Display for MatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound { best_ratio: Some(r) } => write!(
                f,
                "old text not found (closest window similarity {r:.2}, below {SIMILARITY_THRESHOLD})"
            ),
            Self::NotFound { best_ratio: None } => write!(f, "old text not found"),
            Self::Ambiguous {
                count,
                strategy,
                sites,
            } => {
                let at = if sites.is_empty() {
                    String::new()
                } else {
                    let listed: Vec<String> = sites.iter().map(|s| s.line.to_string()).collect();
                    let more = if *count > sites.len() { ", …" } else { "" };
                    format!("; candidates at lines {}{more}", listed.join(", "))
                };
                // `replace_all` 只作用于精确匹配（见 `patchset::apply_hunks`），
                // 所以这句建议只在精确重复时成立，模糊候选下会误导模型白撞一轮。
                let hint = if strategy.is_exact() {
                    "include more context to make it unique, or set replace_all=true to change every occurrence"
                } else {
                    "include more context (or a unique anchor) so the old text matches exactly once"
                };
                write!(
                    f,
                    "old text matches {count} times ({}){at} — {hint}",
                    strategy.describe()
                )
            }
        }
    }
}

impl MatchError {
    /// 给模型看的完整说明：在 [`Display`] 之上，逐条附上候选位置的行号与原文片段，
    /// 让模型能直接决定「该给哪一处加唯一锚点」，而不是拿同一个 `old` 反复重试。
    pub fn to_model_message(&self) -> String {
        let head = self.to_string();
        match self {
            Self::Ambiguous { sites, .. } if !sites.is_empty() => {
                let mut out = String::with_capacity(head.len() + 1024);
                out.push_str(&head);
                out.push('\n');
                out.push_str("candidates:\n");
                for s in sites {
                    out.push_str(&format!("--- line {} ---\n{}", s.line, s.snippet));
                }
                out
            }
            _ => head,
        }
    }
}

/// 在 `content` 中定位 `old` 并给出替换方案。`old` 不得为空（调用方保证）。
pub fn locate(content: &str, old: &str, new: &str) -> Result<HunkMatch, MatchError> {
    let exact: Vec<usize> = content.match_indices(old).map(|(i, _)| i).collect();
    match exact.len() {
        1 => {
            return Ok(HunkMatch {
                start: exact[0],
                end: exact[0] + old.len(),
                replacement: new.to_string(),
                strategy: MatchStrategy::Exact,
            })
        }
        n if n > 1 => return Err(exact_ambiguous(content, old, n)),
        _ => {}
    }

    let index = LineIndex::new(content);
    let (old_lines, trailing_nl) = split_hunk_lines(old);
    if old_lines.is_empty() || old_lines.len() > index.len() {
        return Err(MatchError::NotFound { best_ratio: None });
    }
    let window_count = index.len() - old_lines.len() + 1;

    // 1. 行尾空白
    let hits: Vec<usize> = (0..window_count)
        .filter(|&i| {
            old_lines
                .iter()
                .enumerate()
                .all(|(j, o)| index.line(content, i + j).trim_end() == o.trim_end())
        })
        .collect();
    if let Some(m) = unique(
        &hits,
        MatchStrategy::TrailingWhitespace,
        sites_from_windows(&index, content, &hits, old_lines.len()),
        |i| index.span(i, old_lines.len(), trailing_nl),
        |_| new.to_string(),
    )? {
        return Ok(m);
    }

    // 2. 统一缩进差
    let hits: Vec<(usize, IndentShift)> = (0..window_count)
        .filter_map(|i| indent_shift(&index, content, i, &old_lines).map(|s| (i, s)))
        .collect();
    match hits.len() {
        1 => {
            let (i, shift) = &hits[0];
            let (start, end) = index.span(*i, old_lines.len(), trailing_nl);
            return Ok(HunkMatch {
                start,
                end,
                replacement: shift.apply(new),
                strategy: MatchStrategy::Indentation {
                    shift: shift.signed(),
                },
            });
        }
        n if n > 1 => {
            let starts: Vec<usize> = hits.iter().map(|(i, _)| *i).collect();
            return Err(MatchError::Ambiguous {
                count: n,
                strategy: MatchStrategy::Indentation {
                    shift: hits[0].1.signed(),
                },
                sites: sites_from_windows(&index, content, &starts, old_lines.len()),
            });
        }
        _ => {}
    }

    // 3. 相似度
    if index.len() > MAX_SIMILARITY_LINES {
        return Err(MatchError::NotFound { best_ratio: None });
    }
    let old_joined = old_lines.join("\n");
    let mut best: f32 = 0.0;
    let mut candidates: Vec<(usize, f32)> = Vec::new();
    for i in 0..window_count {
        let (start, end) = index.span(i, old_lines.len(), false);
        let window = &content[start..end];
        // ratio = 2·匹配数 / (n+m) ≤ 2·min(n,m) / (n+m)：长度差过大的窗口不可能达阈值，
        // 先按长度剪掉，避免对每个窗口都跑字符级 diff。
        let (n, m) = (old_joined.len(), window.len());
        let upper = 2.0 * n.min(m) as f32 / (n + m).max(1) as f32;
        if upper < SIMILARITY_THRESHOLD {
            continue;
        }
        // 字符级：行级 ratio 会把「一个错别字」当作整行不同，无法体现相近程度。
        let ratio = TextDiff::from_chars(old_joined.as_str(), window).ratio();
        best = best.max(ratio);
        if ratio >= SIMILARITY_THRESHOLD {
            candidates.push((i, ratio));
        }
    }
    match candidates.len() {
        1 => {
            let (i, ratio) = candidates[0];
            let (start, end) = index.span(i, old_lines.len(), trailing_nl);
            Ok(HunkMatch {
                start,
                end,
                replacement: new.to_string(),
                strategy: MatchStrategy::Similarity { ratio },
            })
        }
        0 => Err(MatchError::NotFound {
            best_ratio: Some(best),
        }),
        n => {
            let starts: Vec<usize> = candidates.iter().map(|(i, _)| *i).collect();
            Err(MatchError::Ambiguous {
                count: n,
                strategy: MatchStrategy::Similarity {
                    ratio: candidates[0].1,
                },
                sites: sites_from_windows(&index, content, &starts, old_lines.len()),
            })
        }
    }
}

fn unique(
    hits: &[usize],
    strategy: MatchStrategy,
    sites: Vec<CandidateSite>,
    span: impl Fn(usize) -> (usize, usize),
    replacement: impl Fn(usize) -> String,
) -> Result<Option<HunkMatch>, MatchError> {
    match hits.len() {
        0 => Ok(None),
        1 => {
            let (start, end) = span(hits[0]);
            Ok(Some(HunkMatch {
                start,
                end,
                replacement: replacement(hits[0]),
                strategy,
            }))
        }
        n => Err(MatchError::Ambiguous {
            count: n,
            strategy,
            sites,
        }),
    }
}

/// 精确匹配重复：候选位置按字节偏移定位到行，片段上下各留一行作为锚点。
fn exact_ambiguous(content: &str, old: &str, count: usize) -> MatchError {
    let index = LineIndex::new(content);
    let (old_lines, _) = split_hunk_lines(old);
    let k = old_lines.len().max(1);
    let sites = content
        .match_indices(old)
        .take(MAX_REPORTED_CANDIDATES)
        .map(|(off, _)| {
            let li = line_containing(&index, off);
            CandidateSite {
                line: li + 1,
                snippet: render_with_pad(&index, content, li, k, 1),
            }
        })
        .collect();
    MatchError::Ambiguous {
        count,
        strategy: MatchStrategy::Exact,
        sites,
    }
}

/// 把窗口起点列表转成候选片段（最多 [`MAX_REPORTED_CANDIDATES`] 个）。
fn sites_from_windows(
    index: &LineIndex,
    content: &str,
    starts: &[usize],
    k: usize,
) -> Vec<CandidateSite> {
    starts
        .iter()
        .take(MAX_REPORTED_CANDIDATES)
        .map(|&i| CandidateSite {
            line: i + 1,
            snippet: render_window(index, content, i, k),
        })
        .collect()
}

/// 上下各扩 `pad` 行渲染窗口（窗口本身 + 邻行锚点）。
fn render_with_pad(index: &LineIndex, content: &str, start: usize, k: usize, pad: usize) -> String {
    let s = start.saturating_sub(pad);
    let e = (start + k + pad).min(index.len());
    render_window(index, content, s, e.saturating_sub(s))
}

/// 渲染 `[i, i+k)` 行窗口：左侧行号 + 原文，超长行截断；行数超 [`MAX_SNIPPET_LINES`]
/// 时保留头 [`SNIPPET_HEAD_LINES`] 行与尾部若干行，中间以省略标记代替。
fn render_window(index: &LineIndex, content: &str, i: usize, k: usize) -> String {
    if i >= index.len() || k == 0 {
        return String::new();
    }
    let end = (i + k).min(index.len());
    let mut rows: Vec<usize> = (i..end).collect();
    let mut omitted = 0usize;
    if rows.len() > MAX_SNIPPET_LINES {
        let tail = MAX_SNIPPET_LINES - SNIPPET_HEAD_LINES - 1;
        omitted = rows.len() - SNIPPET_HEAD_LINES - tail;
        let mut trimmed: Vec<usize> = rows[..SNIPPET_HEAD_LINES].to_vec();
        trimmed.extend_from_slice(&rows[rows.len() - tail..]);
        rows = trimmed;
    }
    let mut out = String::new();
    for (n, &r) in rows.iter().enumerate() {
        if omitted > 0 && n == SNIPPET_HEAD_LINES {
            out.push_str(&format!("      … {omitted} lines omitted\n"));
        }
        out.push_str(&format!(
            "{:>6} | {}\n",
            r + 1,
            truncate_chars(index.line(content, r), MAX_SNIPPET_LINE_CHARS)
        ));
    }
    out
}

/// 包含字节偏移 `off` 的行下标（0-based）。
fn line_containing(index: &LineIndex, off: usize) -> usize {
    index
        .starts
        .partition_point(|&s| s <= off)
        .saturating_sub(1)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

/// `old` 按 `\n` 切行；末尾换行产生的空尾行去掉并记为 `trailing_nl`，
/// 使替换范围包含被匹配最后一行的换行符，与精确子串替换的效果一致。
fn split_hunk_lines(old: &str) -> (Vec<&str>, bool) {
    let mut lines: Vec<&str> = old.split('\n').collect();
    let trailing_nl = lines.len() > 1 && lines.last() == Some(&"");
    if trailing_nl {
        lines.pop();
    }
    (lines, trailing_nl)
}

/// 文件行的字节偏移表。`ends` 不含换行符，`ends_nl` 含（最后一行无换行时二者相等）。
struct LineIndex {
    starts: Vec<usize>,
    ends: Vec<usize>,
    ends_nl: Vec<usize>,
}

impl LineIndex {
    fn new(content: &str) -> Self {
        let mut starts = Vec::new();
        let mut ends = Vec::new();
        let mut ends_nl = Vec::new();
        let mut pos = 0;
        for seg in content.split_inclusive('\n') {
            starts.push(pos);
            let with_nl = pos + seg.len();
            ends.push(with_nl - usize::from(seg.ends_with('\n')));
            ends_nl.push(with_nl);
            pos = with_nl;
        }
        if content.is_empty() || content.ends_with('\n') {
            // 末尾空行：让 `old` 以空行结尾时也能匹配到文件末尾。
            starts.push(pos);
            ends.push(pos);
            ends_nl.push(pos);
        }
        Self {
            starts,
            ends,
            ends_nl,
        }
    }

    fn len(&self) -> usize {
        self.starts.len()
    }

    fn line<'c>(&self, content: &'c str, i: usize) -> &'c str {
        &content[self.starts[i]..self.ends[i]]
    }

    /// 从第 `i` 行起 `k` 行的字节范围。
    fn span(&self, i: usize, k: usize, include_last_newline: bool) -> (usize, usize) {
        let last = i + k - 1;
        let end = if include_last_newline {
            self.ends_nl[last]
        } else {
            self.ends[last]
        };
        (self.starts[i], end)
    }
}

/// 窗口与 hunk 之间统一的缩进差：`Add(p)` 文件每个非空行比 hunk 多前缀 `p`；
/// `Remove(p)` 文件每个非空行比 hunk 少前缀 `p`。
#[derive(Debug, Clone, PartialEq)]
enum IndentShift {
    Add(String),
    Remove(String),
}

impl IndentShift {
    fn signed(&self) -> i64 {
        match self {
            Self::Add(p) => p.chars().count() as i64,
            Self::Remove(p) => -(p.chars().count() as i64),
        }
    }

    /// 把 `new` 的每个非空行按同一差值重新缩进，使替换结果贴合文件既有缩进。
    fn apply(&self, new: &str) -> String {
        let mut out = String::with_capacity(new.len());
        for (idx, line) in new.split('\n').enumerate() {
            if idx > 0 {
                out.push('\n');
            }
            if line.trim().is_empty() {
                out.push_str(line);
                continue;
            }
            match self {
                Self::Add(p) => {
                    out.push_str(p);
                    out.push_str(line);
                }
                Self::Remove(p) => out.push_str(line.strip_prefix(p.as_str()).unwrap_or(line)),
            }
        }
        out
    }
}

fn leading_ws(s: &str) -> &str {
    let end = s
        .char_indices()
        .find(|(_, c)| !c.is_whitespace())
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    &s[..end]
}

/// 若窗口 `i` 与 hunk 除统一缩进差外逐行相同（忽略行尾空白），返回该差值。
/// 全空行的 hunk 不算命中（没有信息量）。
fn indent_shift(
    index: &LineIndex,
    content: &str,
    i: usize,
    old_lines: &[&str],
) -> Option<IndentShift> {
    let mut shift: Option<IndentShift> = None;
    for (j, o) in old_lines.iter().enumerate() {
        let f = index.line(content, i + j).trim_end();
        let o = o.trim_end();
        let (f_body, o_body) = (f.trim_start(), o.trim_start());
        if f_body.is_empty() && o_body.is_empty() {
            continue;
        }
        if f_body != o_body {
            return None;
        }
        let (f_ws, o_ws) = (leading_ws(f), leading_ws(o));
        let this = if f_ws.len() >= o_ws.len() {
            IndentShift::Add(f_ws.strip_suffix(o_ws)?.to_string())
        } else {
            IndentShift::Remove(o_ws.strip_suffix(f_ws)?.to_string())
        };
        match &shift {
            None => shift = Some(this),
            Some(prev) if *prev != this => return None,
            Some(_) => {}
        }
    }
    shift
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(content: &str, old: &str, new: &str) -> (String, MatchStrategy) {
        let m = locate(content, old, new).unwrap();
        let mut s = content.to_string();
        s.replace_range(m.start..m.end, &m.replacement);
        (s, m.strategy)
    }

    #[test]
    fn exact_match_wins_and_reports_exact() {
        let (out, st) = apply("a\nb\nc\n", "b", "B");
        assert_eq!(out, "a\nB\nc\n");
        assert_eq!(st, MatchStrategy::Exact);
    }

    #[test]
    fn exact_multiple_is_ambiguous() {
        let err = locate("x\nx\n", "x", "y").unwrap_err();
        assert!(matches!(
            err,
            MatchError::Ambiguous {
                count: 2,
                strategy: MatchStrategy::Exact,
                ..
            }
        ));
    }

    #[test]
    fn trailing_whitespace_is_ignored() {
        let content = "fn a() {   \n    1  \n}\n";
        let (out, st) = apply(content, "fn a() {\n    1\n}\n", "fn a() {\n    2\n}\n");
        assert_eq!(st, MatchStrategy::TrailingWhitespace);
        assert_eq!(out, "fn a() {\n    2\n}\n");
    }

    #[test]
    fn crlf_files_match_via_trailing_whitespace() {
        let content = "a\r\nb\r\nc\r\n";
        let (out, st) = apply(content, "b\n", "B\n");
        assert_eq!(st, MatchStrategy::TrailingWhitespace);
        assert_eq!(out, "a\r\nB\nc\r\n");
    }

    #[test]
    fn indentation_shift_is_normalized_and_reapplied() {
        let content = "impl X {\n        fn a() {\n            1\n        }\n}\n";
        let old = "fn a() {\n    1\n}";
        let new = "fn a() {\n    2\n}";
        let (out, st) = apply(content, old, new);
        assert_eq!(st, MatchStrategy::Indentation { shift: 8 });
        assert_eq!(
            out,
            "impl X {\n        fn a() {\n            2\n        }\n}\n"
        );

        // 反向：hunk 比文件多缩进。
        let content = "fn a() {\n    1\n}\n";
        let old = "    fn a() {\n        1\n    }";
        let (out, st) = apply(content, old, "    fn a() {\n        3\n    }");
        assert_eq!(st, MatchStrategy::Indentation { shift: -4 });
        assert_eq!(out, "fn a() {\n    3\n}\n");
    }

    #[test]
    fn inconsistent_indentation_is_not_a_match() {
        let content = "  a\n      b\n";
        let err = locate(content, "a\n  b", "x").unwrap_err();
        assert!(matches!(err, MatchError::NotFound { .. }), "{err:?}");
    }

    #[test]
    fn similarity_matches_unique_close_window() {
        let content = "line one\nline two here\nline three\nline four\nline five\n";
        let old = "line two hre\nline three\nline four";
        let (out, st) = apply(content, old, "X\nY\nZ");
        assert!(matches!(st, MatchStrategy::Similarity { ratio } if ratio >= SIMILARITY_THRESHOLD));
        assert_eq!(out, "line one\nX\nY\nZ\nline five\n");
    }

    #[test]
    fn similarity_below_threshold_reports_best_ratio() {
        let err = locate("alpha\nbeta\ngamma\n", "completely\ndifferent\ntext", "x").unwrap_err();
        match err {
            MatchError::NotFound {
                best_ratio: Some(r),
            } => assert!(r < SIMILARITY_THRESHOLD),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn similarity_multiple_candidates_is_ambiguous() {
        let content = "aaaa bbbb cccc dddd 1\n---\naaaa bbbb cccc dddd 2\n";
        let err = locate(content, "aaaa bbbb cccc dddd X", "y").unwrap_err();
        assert!(
            matches!(
                err,
                MatchError::Ambiguous {
                    count: 2,
                    strategy: MatchStrategy::Similarity { .. },
                    ..
                }
            ),
            "{err:?}"
        );
    }

    #[test]
    fn exact_ambiguity_reports_candidate_lines_and_snippets() {
        // 三处 `x` 分别落在第 1、3、5 行。
        let content = "x\na\nx\na\nx\n";
        let err = locate(content, "x", "y").unwrap_err();
        match &err {
            MatchError::Ambiguous { count, sites, .. } => {
                assert_eq!(*count, 3);
                assert_eq!(
                    sites.iter().map(|s| s.line).collect::<Vec<_>>(),
                    vec![1, 3, 5]
                );
                assert!(sites[0].snippet.contains("1 | x"), "{}", sites[0].snippet);
            }
            other => panic!("{other:?}"),
        }
        let msg = err.to_model_message();
        assert!(msg.contains("candidates at lines 1, 3, 5"), "{msg}");
        assert!(msg.contains("--- line 3 ---"), "{msg}");
        // 精确重复时 `replace_all` 是真正可行的出路，这条建议要保留。
        assert!(msg.contains("replace_all=true"), "{msg}");
    }

    #[test]
    fn fuzzy_ambiguity_carries_snippets_and_drops_replace_all_hint() {
        let content = "aaaa bbbb cccc dddd 1\n---\naaaa bbbb cccc dddd 2\n";
        let err = locate(content, "aaaa bbbb cccc dddd X", "y").unwrap_err();
        let msg = err.to_model_message();
        assert!(msg.contains("candidates at lines 1, 3"), "{msg}");
        assert!(msg.contains("--- line 1 ---"), "{msg}");
        assert!(msg.contains("aaaa bbbb cccc dddd 1"), "{msg}");
        // 模糊候选下精确匹配数为 0，`replace_all` 无从替换 —— 不能再给这个建议。
        assert!(!msg.contains("replace_all"), "{msg}");
    }

    #[test]
    fn candidate_list_is_capped_and_marks_omission() {
        let content = "dup\n".repeat(9);
        let err = locate(&content, "dup", "x").unwrap_err();
        match &err {
            MatchError::Ambiguous { count, sites, .. } => {
                assert_eq!(*count, 9);
                assert_eq!(sites.len(), MAX_REPORTED_CANDIDATES);
                assert_eq!(sites[0].line, 1);
            }
            other => panic!("{other:?}"),
        }
        let msg = err.to_model_message();
        assert!(
            msg.contains("candidates at lines 1, 2, 3, 4, 5, …"),
            "{msg}"
        );
    }

    #[test]
    fn long_snippet_windows_are_truncated_with_omission_marker() {
        // 40 行旧文本 × 两份拷贝：片段只保留头 4 行 + 尾 3 行，中间给省略标记。
        let body: String = (1..=40).map(|i| format!("L{i}\n")).collect();
        let old: String = (1..=40).map(|i| format!("L{i}\n")).collect();
        let content = format!("{body}{body}");
        let err = locate(&content, old.trim_end(), "X").unwrap_err();
        let msg = err.to_model_message();
        assert!(msg.contains("34 lines omitted"), "{msg}");
        assert!(msg.contains("| L39"), "{msg}");
        assert!(!msg.contains("| L20"), "{msg}");
    }

    #[test]
    fn hunk_longer_than_file_is_not_found() {
        assert!(matches!(
            locate("a\n", "a\nb\nc", "x"),
            Err(MatchError::NotFound { .. })
        ));
    }
}
