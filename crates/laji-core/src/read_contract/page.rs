//! 单次 `read_file` 行窗与字符阀。先定行，再套字符预算。

/// `read_file` 的 `limit` 行硬顶。
pub const HARD_CAP_READ_LINES: u32 = 500;
/// 未指定 `limit` 时的默认行数。
pub const DEFAULT_READ_LIMIT: u32 = 200;
/// 模型 `limit` 下限（行）；`0` = 不上抬。
pub const DEFAULT_READ_MIN_LIMIT: u32 = 80;
/// 单次写入模型的字符顶；`0` = 仅行 limit。
pub const DEFAULT_READ_PAGE_MAX_CHARS: u32 = 24_000;
/// 每 session 每 path 最多累计读入字符数；`0` = 不熔断。
///
/// 口径是**体积**而非次数：`3 次/文件` 会把「大文件分段通读」这种合法用法一并拦掉
/// （默认 200 行/页 ⇒ 600 行以上文件续读第 4 页就撞线）。默认值约等于
/// `10 × read_page_max_chars`，即「一个 2000 行上下的文件可以被完整读一遍」。
pub const DEFAULT_READ_MAX_CHARS_PER_PATH: u32 = 200_000;

/// 来自 `[context]` 的页预算。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadPageLimits {
    /// 文件在 offset 后仍有剩余时，模型 `limit` 的下限（行）。`0` = 不上抬。
    pub min_limit: u32,
    /// 单次 `read_file` 写入模型的字符顶。`0` = 仅行 limit。
    pub page_max_chars: u32,
    /// 行硬顶，固定 [`HARD_CAP_READ_LINES`]。
    pub hard_cap_lines: u32,
    /// 未指定 limit 时的默认行数。
    pub default_limit: u32,
}

impl Default for ReadPageLimits {
    fn default() -> Self {
        Self {
            min_limit: DEFAULT_READ_MIN_LIMIT,
            page_max_chars: DEFAULT_READ_PAGE_MAX_CHARS,
            hard_cap_lines: HARD_CAP_READ_LINES,
            default_limit: DEFAULT_READ_LIMIT,
        }
    }
}

impl ReadPageLimits {
    /// 从 `[context]` 构造；行硬顶与默认行数不进 toml。
    pub fn from_context(min_limit: u32, page_max_chars: u32) -> Self {
        Self {
            min_limit,
            page_max_chars,
            hard_cap_lines: HARD_CAP_READ_LINES,
            default_limit: DEFAULT_READ_LIMIT,
        }
    }
}

/// 模型传入的 offset / limit（均可缺省）。
#[derive(Debug, Clone, Copy)]
pub struct PageRequest {
    pub offset: Option<u32>,
    pub limit: Option<u32>,
}

/// 第一阶段：要读的行窗（尚未量字符）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineWindow {
    pub offset: u32,
    pub limit: u32,
    pub limit_raised: bool,
    pub file_line_count: u32,
    pub explicit_limit: bool,
}

/// 第二阶段：字符阀之后的回执语义。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageVerdict {
    Ok {
        offset: u32,
        limit: u32,
        limit_raised: bool,
        footer: Option<String>,
        /// 未指定 limit 且超字符阀：调用方把正文截到该字符数，再按剩余 `LINE|` 重算页脚。
        truncate_to_chars: Option<usize>,
    },
    Overflow {
        message: String,
    },
}

/// 定行窗：上抬小 limit，再 clamp 到硬顶。不读盘。
pub fn resolve_line_window(
    limits: &ReadPageLimits,
    req: PageRequest,
    file_line_count: u32,
) -> LineWindow {
    let offset = req.offset.unwrap_or(1).max(1);
    let explicit_limit = req.limit.is_some();
    let remaining = file_line_count.saturating_sub(offset.saturating_sub(1));
    let mut limit = req.limit.unwrap_or(limits.default_limit).max(1);
    let mut limit_raised = false;
    if explicit_limit && limits.min_limit > 0 && limit < limits.min_limit && remaining > limit {
        let raised = limits.min_limit.min(remaining).min(limits.hard_cap_lines);
        if raised > limit {
            limit = raised;
            limit_raised = true;
        }
    }
    limit = limit.min(limits.hard_cap_lines).max(1);
    LineWindow {
        offset,
        limit,
        limit_raised,
        file_line_count,
        explicit_limit,
    }
}

/// 事实页脚；禁止祈使续页。
pub fn fact_footer(file_line_count: u32, start: u32, end: u32) -> String {
    format!("{file_line_count} lines; showing L{start}–L{end}")
}

/// 对已选出的正文套字符阀。`selected_chars` 是编号行正文（不含页脚）。
pub fn apply_char_budget(
    limits: &ReadPageLimits,
    window: &LineWindow,
    selected_chars: usize,
) -> PageVerdict {
    let start = window.offset;
    let shown_end = start
        .saturating_add(window.limit)
        .saturating_sub(1)
        .min(window.file_line_count);

    if limits.page_max_chars > 0 && selected_chars as u32 > limits.page_max_chars {
        if window.explicit_limit {
            return PageVerdict::Overflow {
                message: format!(
                    "Requested range exceeds read_page_max_chars={} ({} chars). Narrow limit or use grep.",
                    limits.page_max_chars, selected_chars
                ),
            };
        }
        return PageVerdict::Ok {
            offset: start,
            limit: window.limit,
            limit_raised: window.limit_raised,
            footer: None,
            truncate_to_chars: Some(limits.page_max_chars as usize),
        };
    }

    PageVerdict::Ok {
        offset: start,
        limit: window.limit,
        limit_raised: window.limit_raised,
        footer: compose_footer(window, shown_end),
        truncate_to_chars: None,
    }
}

fn compose_footer(window: &LineWindow, shown_end: u32) -> Option<String> {
    let mut parts = Vec::new();
    if window.limit_raised {
        parts.push(format!("limit raised to {}", window.limit));
    }
    if shown_end < window.file_line_count {
        parts.push(fact_footer(
            window.file_line_count,
            window.offset,
            shown_end,
        ));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raises_small_limit_when_remaining() {
        let limits = ReadPageLimits::default();
        let w = resolve_line_window(
            &limits,
            PageRequest {
                offset: Some(1),
                limit: Some(4),
            },
            100,
        );
        assert_eq!(w.limit, 80);
        assert!(w.limit_raised);
        let v = apply_char_budget(&limits, &w, 400);
        match v {
            PageVerdict::Ok {
                limit_raised,
                footer,
                ..
            } => {
                assert!(limit_raised);
                assert!(footer
                    .as_deref()
                    .unwrap_or("")
                    .contains("limit raised to 80"));
                assert!(footer.as_deref().unwrap_or("").contains("showing L1–L80"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn explicit_over_char_budget_is_overflow() {
        let limits = ReadPageLimits {
            page_max_chars: 20,
            ..ReadPageLimits::default()
        };
        let w = resolve_line_window(
            &limits,
            PageRequest {
                offset: Some(1),
                limit: Some(80),
            },
            100,
        );
        match apply_char_budget(&limits, &w, 500) {
            PageVerdict::Overflow { message } => {
                assert!(message.contains("read_page_max_chars"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn implicit_over_char_budget_truncates() {
        let limits = ReadPageLimits {
            page_max_chars: 20,
            ..ReadPageLimits::default()
        };
        let w = resolve_line_window(
            &limits,
            PageRequest {
                offset: None,
                limit: None,
            },
            100,
        );
        match apply_char_budget(&limits, &w, 500) {
            PageVerdict::Ok {
                truncate_to_chars, ..
            } => assert_eq!(truncate_to_chars, Some(20)),
            other => panic!("unexpected {other:?}"),
        }
    }
}
