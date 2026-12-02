//! L0 跨 Agent session 摘要注入：同 workspace 内其它 chat session 的结构化记忆。
//!
//! 数据源：`workspace_session_summaries`（runtime 在 Run 终态写入）。
//! 新 session（`parent_run_id = None`）首轮注入；续聊 session 排除当前 session_root 避免与 history 重复。
//! 每条只多给**一句**「上次聊到哪」（收敛过的结论句），不铺会话正文。

use laji_core::WorkspaceSessionSummary;

/// 单条「上次聊到哪」的字符上限：情景线索要能读出一件事，但不能吃预算。
const GIST_MAX_CHARS: usize = 160;

/// 渲染 recent sessions 段；`exclude_session_root` 用于续聊时跳过当前 session。
pub fn session_history_section(
    summaries: &[WorkspaceSessionSummary],
    exclude_session_root: Option<&str>,
    max_chars: usize,
) -> Option<String> {
    if max_chars == 0 || summaries.is_empty() {
        return None;
    }
    let filtered: Vec<&WorkspaceSessionSummary> = summaries
        .iter()
        .filter(|s| {
            exclude_session_root
                .map(|ex| ex != s.session_root_run_id)
                .unwrap_or(true)
        })
        .collect();
    if filtered.is_empty() {
        return None;
    }

    let mut lines: Vec<String> = Vec::new();
    lines.push(
        "# Recent workspace sessions (other agents/tasks in this workspace; verify paths before reuse)"
            .to_string(),
    );
    lines.push(String::new());
    for s in filtered {
        lines.push(format!("## {}", s.title));
        lines.push(format!(
            "- status: {:?}; turns: {}; updated: {}",
            s.status,
            s.turn_count,
            format_ts(s.updated_at_ms)
        ));
        if !s.files_changed.is_empty() {
            lines.push(format!("- files: {}", s.files_changed.join(", ")));
        }
        // 一句「上次聊到哪」：`conclusion` / `outcome_excerpt` 首句，两者都是
        // `extract_conclusion` 收敛过的整句。只给一句、单行、按条截断：
        // 既不像整段正文那样吃满预算，也不会被模型当成本轮事实。
        if let Some(gist) = session_gist(s) {
            lines.push(format!("- last: {gist}"));
        }
        lines.push(format!("- session_root: `{}`", s.session_root_run_id));
        lines.push(String::new());
    }

    let text = lines.join("\n").trim_end().to_string();
    // 预算按**字符**算：`max_chars` 是 `budget.memory_chars` 换算来的字符额度，中文 3 字节/字，
    // 用 `len()` 比会让中文段提前被砍掉三分之二。
    if text.chars().count() <= max_chars {
        return Some(text);
    }
    let header = lines[0].chars().count() + lines[1].chars().count();
    if max_chars < header + 24 {
        // 装不下「表头 + 至少一行」时整段不注入：给模型一段被切碎的标题比不给更糟。
        return None;
    }
    Some(crate::truncate_chars(
        &text,
        max_chars,
        "\n… (session memory truncated: context budget)",
    ))
}

/// 一句「上次聊到哪」：`conclusion` 优先，其次 `outcome_excerpt` 首句，压成单行。
fn session_gist(s: &WorkspaceSessionSummary) -> Option<String> {
    let text = s
        .conclusion
        .as_deref()
        .or_else(|| s.outcome_excerpt.lines().next())?
        .trim()
        .replace('\n', " ");
    if text.is_empty() {
        return None;
    }
    Some(crate::clip_chars(&text, GIST_MAX_CHARS))
}

/// 伙伴面的会话史段：同一份摘要，换成宠物能顺口用的中文形态。
///
/// 与 [`session_history_section`] 的差别不只是语言：伙伴面**不需要** status / files /
/// session_root —— 那些是给工程 Agent 复用坐标的，宠物拿着只会照着念。只留
/// 「什么时候」「聊了什么」「上次聊到哪」，她才答得出「昨天我们说了什么」。
///
/// 这段是桌宠唯一的跨会话记忆来源：她的语义记忆库由 `builtin:remember` 与归纳作业
/// 慢慢长，而「记得昨天」靠的是这里（会话摘要每轮终态自动写入，不依赖模型主动记）。
pub fn companion_history_section(
    summaries: &[WorkspaceSessionSummary],
    exclude_session_root: Option<&str>,
    max_chars: usize,
) -> Option<String> {
    if max_chars == 0 || summaries.is_empty() {
        return None;
    }
    let mut kept: Vec<&WorkspaceSessionSummary> = summaries
        .iter()
        .filter(|s| {
            exclude_session_root
                .map(|ex| ex != s.session_root_run_id)
                .unwrap_or(true)
        })
        .collect();
    if kept.is_empty() {
        return None;
    }
    // 新的在前：越近的会话越可能被追问「昨天」；超出条数的旧会话整条丢。
    kept.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    let now_ms = now_ms();

    let mut lines: Vec<String> = vec![
        "# 你和他之前聊过的".to_string(),
        "（更早的会话，想起来就自然用，不要逐条复述。被问「昨天说过什么」就从这里答。）"
            .to_string(),
        String::new(),
    ];
    for s in kept.into_iter().take(COMPANION_HISTORY_MAX_ITEMS) {
        let when = when_label(s.updated_at_ms, now_ms);
        let title = s.title.trim();
        let head = if title.is_empty() {
            format!("- {when}")
        } else {
            format!("- {when}｜「{}」", crate::clip_chars(title, 40))
        };
        match session_gist(s) {
            Some(gist) => lines.push(format!("{head}：{gist}")),
            None => lines.push(head),
        }
    }

    let text = lines.join("\n").trim_end().to_string();
    if text.chars().count() <= max_chars {
        return Some(text);
    }
    // 同上：预算装不下「表头 + 至少一行」就整段不注入，不要给一段被切碎的记忆。
    let header = lines[0].chars().count() + lines[1].chars().count();
    if max_chars < header + 24 {
        return None;
    }
    Some(crate::clip_chars(&text, max_chars))
}

/// 伙伴面最多列几条会话：再多她会开始逐条念，用户要的是「记得」，不是纪要。
const COMPANION_HISTORY_MAX_ITEMS: usize = 5;

/// 相对日期：宠物说的是「昨天」而不是 `1d ago`。
///
/// 必须按**本地日历日**算，不能除以 86_400_000：本地 23:33 和第二天 10:58 只差 11 小时，
/// 除法会把它叫成「今天」，而用户嘴里那就是「昨天」——他要问「昨天说了什么」时对不上。
fn when_label(updated_at_ms: i64, now_ms: i64) -> String {
    use chrono::{Local, TimeZone};
    if updated_at_ms <= 0 {
        return "之前".into();
    }
    let date_of = |ms: i64| {
        Local
            .timestamp_millis_opt(ms)
            .single()
            .map(|t| t.date_naive())
    };
    let days = match (date_of(now_ms), date_of(updated_at_ms)) {
        (Some(now), Some(then)) => (now - then).num_days().max(0),
        // 拿不到本地时区（极端环境）时退回 24 小时整除，聊胜于无。
        _ => (now_ms - updated_at_ms).max(0) / 86_400_000,
    };
    match days {
        0 => "今天".into(),
        1 => "昨天".into(),
        2..=30 => format!("{days} 天前"),
        _ => "更早".into(),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn format_ts(ms: i64) -> String {
    if ms <= 0 {
        return "unknown".into();
    }
    let secs = ms / 1000;
    let days = secs / 86_400;
    if days > 0 {
        format!("{days}d ago")
    } else {
        let hours = secs / 3600;
        if hours > 0 {
            format!("{hours}h ago")
        } else {
            "recent".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::RunStatus;

    fn sample(id: &str, title: &str) -> WorkspaceSessionSummary {
        WorkspaceSessionSummary {
            session_root_run_id: id.into(),
            workspace_root: "/w".into(),
            latest_run_id: format!("{id}-latest"),
            title: title.into(),
            status: RunStatus::Completed,
            files_changed: vec!["src/a.rs".into()],
            outcome_excerpt: "fixed primary key dup".into(),
            turn_count: 2,
            updated_at_ms: 1_700_000_000_000,
            conclusion: None,
            coverage_json: None,
            coverage_note: None,
            title_discriminator: None,
        }
    }

    #[test]
    fn companion_section_speaks_chinese_and_skips_the_current_session() {
        let items = vec![
            sample("s1", "你能看看我在干什么吗"),
            sample("s2", "整理桌面"),
        ];
        let s = companion_history_section(&items, Some("s1"), 4000).unwrap();
        assert!(s.starts_with("# 你和他之前聊过的"), "{s}");
        assert!(s.contains("「整理桌面」"), "{s}");
        assert!(s.contains("fixed primary key dup"), "{s}");
        assert!(
            !s.contains("你能看看我在干什么吗"),
            "当前会话不该进记忆段: {s}"
        );
    }

    /// 没有别的会话时不产生空壳段：桌宠的第一天不该被塞一段「你和他之前聊过的」+ 空白。
    #[test]
    fn companion_section_is_absent_when_only_the_current_session_exists() {
        assert!(companion_history_section(&[], None, 1000).is_none());
        assert!(companion_history_section(&[sample("s1", "x")], Some("s1"), 1000).is_none());
        assert!(companion_history_section(&[sample("s1", "x")], None, 0).is_none());
    }

    /// 「昨天」是宠物能直接回给用户的时间说法；`1d ago` 她会照念。
    #[test]
    fn companion_section_labels_relative_days() {
        let mut one = sample("s1", "昨天聊的");
        one.updated_at_ms = now_ms() - 90_000_000;
        let s = companion_history_section(&[one], None, 4000).unwrap();
        assert!(s.contains("- 昨天｜「昨天聊的」"), "{s}");
    }

    /// 条数封顶：她要的是「记得」，不是把十次会话念一遍。
    #[test]
    fn companion_section_caps_items_and_budget() {
        let items: Vec<_> = (0..12)
            .map(|i| sample(&format!("s{i}"), &format!("task {i}")))
            .collect();
        let s = companion_history_section(&items, None, 8000).unwrap();
        assert_eq!(
            s.lines().filter(|l| l.starts_with("- ")).count(),
            COMPANION_HISTORY_MAX_ITEMS
        );
        let clipped = companion_history_section(&items, None, 120).unwrap();
        assert!(
            clipped.chars().count() <= 120,
            "{}",
            clipped.chars().count()
        );
    }

    #[test]
    fn renders_and_excludes_current_session() {
        let items = vec![sample("s1", "fix pk"), sample("s2", "waf ui")];
        let s = session_history_section(&items, Some("s1"), 4000).unwrap();
        assert!(!s.contains("session_root: `s1`"));
        assert!(s.contains("waf ui"));
    }

    #[test]
    fn injects_one_line_gist_not_the_whole_excerpt() {
        // 情景段给一句「上次聊到哪」，不铺会话正文：多行摘要只取首句。
        let mut one = sample("s1", "fix pk");
        one.outcome_excerpt = "换掉了主键重复。\n第二段不该出现在注入里".into();
        let s = session_history_section(&[one], None, 4000).unwrap();
        assert!(s.contains("- last: 换掉了主键重复。"), "{s}");
        assert!(!s.contains("第二段不该出现"), "excerpt tail leaked: {s}");
    }

    #[test]
    fn gist_prefers_conclusion_and_is_clipped() {
        let mut one = sample("s1", "long");
        one.outcome_excerpt = "甲".repeat(500);
        one.conclusion = Some("乙".repeat(500));
        let s = session_history_section(&[one], None, 4000).unwrap();
        let line = s.lines().find(|l| l.starts_with("- last: ")).unwrap();
        assert_eq!(line.chars().count(), "- last: ".len() + GIST_MAX_CHARS);
        assert!(
            !s.contains('甲'),
            "should prefer conclusion over excerpt: {s}"
        );
    }

    /// 跨午夜：本地 23:30 到次日 10:58 只差 11 小时，但用户嘴里那就是「昨天」。
    #[test]
    fn relative_label_uses_local_calendar_days_not_24h_blocks() {
        use chrono::{Duration, Local, TimeZone};
        let now = Local::now();
        let yesterday_2330 = (now.date_naive() - Duration::days(1))
            .and_hms_opt(23, 30, 0)
            .unwrap();
        let y_ms = Local
            .from_local_datetime(&yesterday_2330)
            .single()
            .unwrap()
            .timestamp_millis();
        assert_eq!(when_label(y_ms, now.timestamp_millis()), "昨天");

        let three_days = (now.date_naive() - Duration::days(3))
            .and_hms_opt(9, 0, 0)
            .unwrap();
        let t_ms = Local
            .from_local_datetime(&three_days)
            .single()
            .unwrap()
            .timestamp_millis();
        assert_eq!(when_label(t_ms, now.timestamp_millis()), "3 天前");
    }

    #[test]
    fn truncates_when_over_budget() {
        let items: Vec<_> = (0..20)
            .map(|i| sample(&format!("s{i}"), &format!("task {i}")))
            .collect();
        let s = session_history_section(&items, None, 200).unwrap();
        assert!(s.contains("truncated"));
    }

    // ---------------------------------------------------------------
    // 伙伴面日期：今天 / 昨天 / N 天前 / 更早 / 之前 五个档位都要有边界测试。
    // 它直接决定她能不能把「11 月 1 号」对上摘要里的「3 天前」。
    // ---------------------------------------------------------------

    /// 同一天内（哪怕只差一小时）必须说「今天」；按 24 小时整除会把它算成「昨天」。
    #[test]
    fn companion_section_calls_same_calendar_day_today() {
        use chrono::{Local, TimeZone};
        let now = Local::now();
        let midnight = now.date_naive().and_hms_opt(0, 0, 1).unwrap();
        let midnight_ms = Local
            .from_local_datetime(&midnight)
            .single()
            .unwrap()
            .timestamp_millis();
        // 取今天凌晨与此刻的中点：无论几点跑，它都落在同一个本地日历日。
        let mid = (midnight_ms + now.timestamp_millis()) / 2;
        let mut one = sample("s1", "刚聊的");
        one.updated_at_ms = mid;
        let s = companion_history_section(&[one], None, 4000).unwrap();
        assert!(s.contains("- 今天｜「刚聊的」"), "{s}");
    }

    /// 30 天以内给「N 天前」；超过给「更早」；时间戳缺失/异常给「之前」——不编造日期。
    #[test]
    fn companion_section_labels_stale_and_missing_timestamps() {
        let now = now_ms();
        assert_eq!(when_label(now - 40 * 86_400_000, now), "更早");
        assert_eq!(when_label(0, now), "之前");
        assert_eq!(when_label(-1, now), "之前");
    }

    /// 新的在前：输入顺序不可信（store 只保证 limit，不保证与注入顺序一致）。
    #[test]
    fn companion_section_puts_the_newest_first_even_when_input_is_unsorted() {
        let now = now_ms();
        let mut older = sample("s1", "旧的");
        older.updated_at_ms = now - 5 * 86_400_000;
        let mut newer = sample("s2", "新的");
        newer.updated_at_ms = now - 86_400_000;
        let s = companion_history_section(&[older, newer], None, 4000).unwrap();
        let first = s.lines().find(|l| l.starts_with("- ")).unwrap();
        assert!(first.contains("新的"), "{s}");
    }

    /// 标题为空时只给时间，不输出「「」」这种空引号。
    #[test]
    fn companion_section_tolerates_a_titleless_summary() {
        let s = companion_history_section(&[sample("s1", "   ")], None, 4000).unwrap();
        assert!(!s.contains("「」"), "{s}");
        assert!(s.lines().any(|l| l.starts_with("- 更早")), "{s}");
    }

    /// 伙伴面同样优先 `conclusion`，且必须压成一行（多行会被她逐段背）。
    #[test]
    fn companion_gist_prefers_conclusion_and_stays_on_one_line() {
        let mut one = sample("s1", "x");
        one.outcome_excerpt = "首句不该用\n第二段".into();
        one.conclusion = Some("换掉了主键重复。\n第二段".into());
        let s = companion_history_section(&[one], None, 4000).unwrap();
        assert!(s.contains("「x」：换掉了主键重复。 第二段"), "{s}");
        assert!(!s.contains("首句不该用"), "{s}");
    }

    /// 预算契约：两段都不能超过 `max_chars` 字符（中文 3 字节/字，按字节算会砍掉三分之二），
    /// 预算小到装不下「表头 + 一行」时宁可不注入。
    #[test]
    fn both_sections_never_exceed_the_budget_in_chars() {
        let items: Vec<_> = (0..12)
            .map(|i| sample(&format!("s{i}"), &"很长的标题".repeat(4)))
            .collect();
        for max in 1..=240usize {
            if let Some(out) = companion_history_section(&items, None, max) {
                assert!(
                    out.chars().count() <= max,
                    "companion max={max} got {} chars",
                    out.chars().count()
                );
            }
            if let Some(out) = session_history_section(&items, None, max) {
                assert!(
                    out.chars().count() <= max,
                    "engine max={max} got {} chars",
                    out.chars().count()
                );
            }
        }
    }

    /// 预算过小时整段不注入，而不是塞一段被切碎的标题：
    /// 碎片化记忆会让她照着念半句话，比没有更差。
    #[test]
    fn both_sections_stay_silent_when_the_budget_cannot_hold_one_item() {
        let items = vec![sample("s1", "整理桌面")];
        assert!(companion_history_section(&items, None, 40).is_none());
        assert!(session_history_section(&items, None, 40).is_none());
    }
}
