//! Parse complete commands only. Execution and safety checks live elsewhere.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum StreamAction {
    Open(String),
    Focus(String),
    Navigate(String),
    SwitchTab(String),
    ClickLabel(String),
    CdpClick(u32),
    CdpType { index: u32, text: String },
    Click { x: f64, y: f64, kind: &'static str },
    Hover { x: f64, y: f64 },
    Drag { x:f64, y:f64, to_x:f64, to_y:f64 },
    Note(String),
    TypeFact(String),
    Fill { name:String, value:String, point:Option<(f64,f64)> },
    Type(String),
    Append(String),
    Key(String),
    Scroll { x: Option<f64>, y: Option<f64>, dy: i64 },
    Wait(u64),
    WaitFor(String),
    Verify,
    Done(String),
    AskUser(String),
    Blocked(String),
}

impl StreamAction {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Open(_) | Self::Focus(_) => "切换应用",
            Self::Navigate(_) | Self::SwitchTab(_) => "切换页面",
            Self::ClickLabel(_) | Self::CdpClick(_) | Self::Click { .. } => "点击",
            Self::Drag { .. } => "拖动",
            Self::Hover { .. } => "悬停",
            Self::Fill { .. } | Self::CdpType { .. } => "填写并核对字段".into(),
            Self::Type(_) | Self::Append(_) | Self::TypeFact(_) => "输入文字",
            Self::Key(_) => "按键",
            Self::Scroll { .. } => "滚动",
            Self::WaitFor(_) | Self::Wait(_) => "等待界面",
            Self::Note(_) => "记录信息",
            _ => "检查结果",
        }
    }

    pub(super) fn progress_detail(&self) -> String {
        fn clip(s: &str, max: usize) -> String {
            let mut out: String = s.chars().take(max).collect();
            if s.chars().count() > max {
                out.push('…');
            }
            out
        }
        match self {
            Self::Open(url) if super::motor::web_target(url) => format!("请求打开网页 {}", clip(url, 32)),
            Self::Open(app) | Self::Focus(app) => format!("切换应用 {}", clip(app, 24)),
            Self::Navigate(url) => format!("打开网页 {}", clip(url, 32)),
            Self::SwitchTab(q) => format!("切到标签页「{}」", clip(q, 20)),
            Self::ClickLabel(lbl) => format!("点击「{}」", clip(lbl, 20)),
            Self::CdpClick(i) => format!("DOM 点击 [{i}]"),
            Self::CdpType { index, .. } => format!("DOM 输入 [{index}]"),
            Self::Click { x, y, kind } => {
                let verb = match *kind {
                    "doubleclick" => "双击",
                    "rightclick" => "右键",
                    _ => "点击",
                };
                format!("{verb} ({:.0}, {:.0})", x, y)
            }
            Self::Drag { x,y,to_x,to_y } => format!("拖动 ({x:.0},{y:.0}) → ({to_x:.0},{to_y:.0})"),
            Self::Hover { x, y } => format!("悬停 ({:.0}, {:.0})", x, y),
            Self::Fill { .. } => "填写并核对字段".into(),
            Self::Type(_) | Self::Append(_) | Self::TypeFact(_) => "输入文字".into(),
            Self::Key(k) => format!("按键 {}", clip(k, 20)),
            Self::Scroll { dy, .. } => if *dy < 0 { "向下滚动".into() } else { "向上滚动".into() },
            Self::WaitFor(_) => "等待目标控件".into(),
            Self::Wait(ms) => format!("等待界面 {ms}ms"),
            Self::Note(_) => "记录关键信息".into(),
            _ => "检查结果".into(),
        }
    }

    pub(super) fn is_click_only(&self) -> bool {
        matches!(self, Self::Click { .. } | Self::ClickLabel(_) | Self::CdpClick(_) | Self::Hover { .. } | Self::Drag { .. })
    }

    pub(super) fn same_or_near(&self, other: &Self) -> bool {
        if self == other {
            return true;
        }
        match (self, other) {
            (
                Self::Click { x: x1, y: y1, kind: k1 },
                Self::Click { x: x2, y: y2, kind: k2 },
            ) => k1 == k2 && (x1 - x2).abs() <= 28.0 && (y1 - y2).abs() <= 28.0,
            _ => false,
        }
    }
}

pub(super) fn parse_stream_action(raw: &str) -> Option<StreamAction> {
    let mut line = raw
        .trim()
        .trim_matches('`')
        .trim_start_matches(|c: char| c == '-' || c == '*' || c == '•')
        .trim();
    // 兼容模型偶尔带上的数字编号（如 "1. CLICK 500 500" 或 "2) TYPE hi"）
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0 {
        let after = &line[digits..];
        if let Some(rest) = after.strip_prefix('.').or_else(|| after.strip_prefix(')')) {
            line = rest.trim().trim_matches('`').trim();
        }
    }
    if line.is_empty() || line.starts_with("```") || line.starts_with('#') {
        return None;
    }
    // Support compact call syntax like `CLICK(320, 45)` or `HOVER(80, 760)`
    let (cmd, rest) = if let Some(paren) = line.find('(') {
        let head = line[..paren].trim();
        if !head.is_empty() && head.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_') {
            (head.to_ascii_uppercase(), line[paren..].trim())
        } else {
            match line.split_once(char::is_whitespace) {
                Some((c, r)) => (c.trim().to_ascii_uppercase(), r.trim()),
                None => (line.to_ascii_uppercase(), ""),
            }
        }
    } else {
        match line.split_once(char::is_whitespace) {
            Some((c, r)) => (c.trim().to_ascii_uppercase(), r.trim()),
            None => (line.to_ascii_uppercase(), ""),
        }
    };
    fn strip_comment(s: &str) -> &str {
        let s = s.split(" //").next().unwrap_or(s);
        let s = s.split(" #").next().unwrap_or(s);
        s.trim()
    }
    match cmd.as_str() {
        "OPEN" | "LAUNCH" if !rest.is_empty() => Some(StreamAction::Open(rest.to_string())),
        "FOCUS" if super::motor::web_target(rest) => Some(StreamAction::Open(rest.to_owned())),
        "FOCUS" if !rest.is_empty() => Some(StreamAction::Focus(rest.to_string())),
        "NAVIGATE" if !rest.is_empty() => Some(StreamAction::Navigate(rest.to_string())),
        "SWITCH_TAB" | "TAB" if !rest.is_empty() => Some(StreamAction::SwitchTab(rest.to_string())),
        "CLICK_LABEL" if !rest.is_empty() => Some(StreamAction::ClickLabel(rest.trim_matches('"').to_owned())),
        "CDP_CLICK" => {
            let idx = strip_comment(rest).parse::<u32>().ok()?;
            Some(StreamAction::CdpClick(idx))
        }
        "CDP_TYPE" => {
            let (idx_s, val) = rest.split_once('=')?;
            let index = idx_s.trim().parse::<u32>().ok()?;
            let text = unescape_type_text(val.trim());
            (!text.is_empty()).then_some(StreamAction::CdpType { index, text })
        }
        "CLICK" | "CLICK_AT" | "DOUBLECLICK" | "RIGHTCLICK" => {
            let clean = strip_comment(rest);
            // Allow `CLICK "Compose"` as a shorthand for CLICK_LABEL when explicitly quoted.
            if cmd == "CLICK"
                && clean.len() >= 3
                && ((clean.starts_with('"') && clean.ends_with('"'))
                    || (clean.starts_with('「') && clean.ends_with('」')))
            {
                let inner = clean.trim_matches(|c| c == '"' || c == '「' || c == '」').trim();
                if !inner.is_empty() {
                    return Some(StreamAction::ClickLabel(inner.to_owned()));
                }
            }
            let nums: Vec<f64> = clean
                .split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')')
                .filter(|s| !s.is_empty())
                .map(|s| s.parse::<f64>().ok().filter(|v| v.is_finite()))
                .collect::<Option<_>>()?;
            if nums.len() != 2 || nums.iter().any(|v| !(0.0..=1000.0).contains(v)) {
                return None;
            }
            let kind = match cmd.as_str() {
                "DOUBLECLICK" => "doubleclick",
                "RIGHTCLICK" => "rightclick",
                _ => "click_at",
            };
            Some(StreamAction::Click {
                x: nums[0].clamp(0.0, 1000.0),
                y: nums[1].clamp(0.0, 1000.0),
                kind,
            })
        }
        "DRAG" if cfg!(any(windows, target_os="macos")) => {
            let coords = strip_comment(rest).split_whitespace().map(|s| {
                s.parse::<f64>().ok().filter(|n| (0.0..=1000.0).contains(n))
            }).collect::<Option<Vec<_>>>()?;
            let [x,y,to_x,to_y] = coords[..] else { return None };
            (x != to_x || y != to_y).then_some(StreamAction::Drag{x,y,to_x,to_y})
        }
        "HOVER" | "MOVE" => {
            let clean = strip_comment(rest);
            let nums: Vec<f64> = clean
                .split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')')
                .filter(|s| !s.is_empty())
                .map(|s| s.parse::<f64>().ok().filter(|v| v.is_finite()))
                .collect::<Option<_>>()?;
            if nums.len() != 2 || nums.iter().any(|v| !(0.0..=1000.0).contains(v)) {
                return None;
            }
            Some(StreamAction::Hover {
                x: nums[0].clamp(0.0, 1000.0),
                y: nums[1].clamp(0.0, 1000.0),
            })
        }
        "NOTE" | "EXTRACT" => Some(StreamAction::Note(rest.to_owned())),
        "FILL" => {
            let (name,value) = rest.split_once('=')?;
            let name = name.trim();
            let value = value.trim();
            if name.is_empty() || name.chars().count() >= 48 || value.is_empty()
                || value.len() > 4096 || value.chars().any(char::is_control) { return None; }
            Some(StreamAction::Fill { name:name.into(), value:value.into(), point:None })
        }
        "TYPE_FACT" => Some(StreamAction::TypeFact(rest.to_ascii_lowercase())),
        "APPEND" if !rest.is_empty() => Some(StreamAction::Append(unescape_type_text(rest))),
        "TYPE" if !rest.is_empty() => Some(StreamAction::Type(unescape_type_text(rest))),
        "KEY" | "PRESS" if !rest.is_empty() => Some(StreamAction::Key(rest.to_string())),
        // Why add directional aliases alongside `SCROLL`: quantized / smaller vision models
        // (e.g. Qwen3.8-27B-4bit in run 85a959b5) repeatedly flip the sign of `dy`, wasting
        // rounds scrolling up and down until hitting the time budget. Explicit direction
        // commands remove the sign-flip ambiguity while keeping `SCROLL <x> <y> <dy>` intact.
        "SCROLL_DOWN" | "SCROLL_UP" => {
            let sign: i64 = if cmd == "SCROLL_DOWN" { -1 } else { 1 };
            let nums: Vec<f64> = strip_comment(rest)
                .split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')')
                .filter(|s| !s.is_empty())
                .map(|s| s.parse::<f64>().ok().filter(|v| v.is_finite()))
                .collect::<Option<_>>()?;
            let default_amount: i64 = 600;
            match nums.as_slice() {
                [] => Some(StreamAction::Scroll { x: None, y: None, dy: sign * default_amount }),
                [amount] => {
                    let mag = (*amount as i64).abs().clamp(1, 3000);
                    Some(StreamAction::Scroll { x: None, y: None, dy: sign * mag })
                }
                [x, y] if (0.0..=1000.0).contains(x) && (0.0..=1000.0).contains(y) => {
                    Some(StreamAction::Scroll {
                        x: Some(x.clamp(0.0, 1000.0)),
                        y: Some(y.clamp(0.0, 1000.0)),
                        dy: sign * default_amount,
                    })
                }
                [x, y, amount] if (0.0..=1000.0).contains(x) && (0.0..=1000.0).contains(y) => {
                    let mag = (*amount as i64).abs().clamp(1, 3000);
                    Some(StreamAction::Scroll {
                        x: Some(x.clamp(0.0, 1000.0)),
                        y: Some(y.clamp(0.0, 1000.0)),
                        dy: sign * mag,
                    })
                }
                _ => None,
            }
        }
        "SCROLL" => {
            let nums: Vec<f64> = rest
                .split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')')
                .filter(|s| !s.is_empty())
                .map(|s| s.parse::<f64>().ok().filter(|v| v.is_finite()))
                .collect::<Option<_>>()?;
            if nums.len() == 3 && nums[..2].iter().all(|v| (0.0..=1000.0).contains(v)) {
                Some(StreamAction::Scroll {
                    x: Some(nums[0].clamp(0.0, 1000.0)),
                    y: Some(nums[1].clamp(0.0, 1000.0)),
                    dy: (nums[2] as i64).clamp(-3000, 3000),
                })
            } else if let [dy] = nums.as_slice() {
                let dy = *dy;
                Some(StreamAction::Scroll {
                    x: None,
                    y: None,
                    dy: (dy as i64).clamp(-3000, 3000),
                })
            } else {
                None
            }
        }
        "WAIT" => {
            let ms = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(500);
            Some(StreamAction::Wait(ms.clamp(50, 1500)))
        }
        "WAIT_FOR" if !rest.is_empty() && rest.chars().count()<48 =>
            Some(StreamAction::WaitFor(rest.trim_matches('"').to_owned())),
        "VERIFY" if rest.is_empty() => Some(StreamAction::Verify),
        "DONE" => Some(StreamAction::Done(if rest.is_empty() { "已完成桌面操作".into() } else { rest.to_string() })),
        "ASK_USER" => Some(StreamAction::AskUser(if rest.is_empty() { "需要用户确认后继续".into() } else { rest.to_string() })),
        "BLOCKED" => Some(StreamAction::Blocked(if rest.is_empty() { "桌面操作受阻".into() } else { rest.to_string() })),
        _ => None,
    }
}

/// Unescape `\n`, `\t`, and `\\` in streamed `TYPE` payloads so multi-line text
/// (e.g. email bodies) survives newline-delimited command framing.
/// Unknown escape sequences (e.g. Windows paths like `C:\Users`) stay literal.
fn unescape_type_text(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_owned();
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_url_routes_to_native_open() {
        assert_eq!(parse_stream_action("FOCUS https://www.google.com"),
            Some(StreamAction::Open("https://www.google.com".into())));
    }

    #[cfg(any(windows, target_os="macos"))]
    #[test]
    fn drag_requires_two_distinct_finite_normalized_points() {
        assert!(matches!(parse_stream_action("DRAG 0 1000 30 40"), Some(StreamAction::Drag{..})));
        for invalid in ["DRAG 0 0 0 0", "DRAG 1 2 3", "DRAG 1 NaN 5 6",
                        "DRAG 1 2 3 1001", "DRAG 1 2 3 4 5", "DRAG -1 0 100 200"] {
            assert_eq!(parse_stream_action(invalid),None);
        }
    }

    #[test]
    fn type_unescapes_multiline_and_preserves_windows_paths() {
        assert_eq!(
            parse_stream_action(r"TYPE hello\n\nworld\tend\\done"),
            Some(StreamAction::Type("hello\n\nworld\tend\\done".into()))
        );
        assert_eq!(
            parse_stream_action(r"TYPE C:\Users\demo\file.txt"),
            Some(StreamAction::Type(r"C:\Users\demo\file.txt".into()))
        );
    }

    #[test]
    fn scroll_progress_label_matches_direction() {
        let down = parse_stream_action("SCROLL_DOWN").unwrap();
        let up = parse_stream_action("SCROLL_UP").unwrap();
        assert_eq!(down.progress_detail(), "向下滚动");
        assert_eq!(up.progress_detail(), "向上滚动");
    }
}


#[test]
fn append_is_explicit_and_preserves_newlines() {
    assert_eq!(parse_stream_action(r"APPEND hello\nworld"),Some(StreamAction::Append("hello\nworld".into())));
    assert_eq!(parse_stream_action("APPEND"),None);
    assert_ne!(parse_stream_action("TYPE x"),parse_stream_action("APPEND x"));
}
