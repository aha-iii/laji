//! 覆盖区间并集与体积熔断。允许空洞；禁止用单一 watermark。

/// 不相交、已合并的闭区间列表 + 本 session 该 path 的累计读入字符数。
///
/// 熔断口径是**体积**（字符），不是「读了几次」：按次数限流会把合法的顺序翻页一并拦掉，
/// 而主流工具（Claude Code / Cline / Gemini / Codex / Aider）全部按体积计量。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CoverageSet {
    intervals: Vec<(u32, u32)>,
    chars: u64,
}

/// `plan_read` 对一次请求的裁决。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoveragePlan {
    /// 读盘：空洞或全新区间。
    Proceed,
    /// 只读未覆盖后缀（同起点扩大 limit，或紧接上一段）。
    ProceedUnread { start: u32, end: u32 },
    /// 请求落在已覆盖并集内，或与并集相交但不是合法后缀。
    ReturnOverlap { covered: String },
    /// 本 session 该 path 累计读入字符已达上限。
    Tripwire { covered: String },
}

impl CoverageSet {
    /// 本 session 该 path 累计读入字符数（cite / 短路不计）。
    pub fn chars(&self) -> u64 {
        self.chars
    }

    pub fn intervals(&self) -> &[(u32, u32)] {
        &self.intervals
    }

    pub fn is_empty(&self) -> bool {
        self.intervals.is_empty()
    }

    pub fn clear(&mut self) {
        self.intervals.clear();
        self.chars = 0;
    }

    pub fn record(&mut self, start: u32, end: u32) {
        if start == 0 || end < start {
            return;
        }
        self.intervals.push((start, end));
        self.intervals.sort_by_key(|i| i.0);
        let mut merged: Vec<(u32, u32)> = Vec::new();
        for (s, e) in self.intervals.drain(..) {
            if let Some(last) = merged.last_mut() {
                if s <= last.1.saturating_add(1) {
                    last.1 = last.1.max(e);
                    continue;
                }
            }
            merged.push((s, e));
        }
        self.intervals = merged;
    }

    /// 记一次成功读盘的字符用量。
    pub fn record_usage(&mut self, chars: usize) {
        self.chars = self.chars.saturating_add(chars as u64);
    }

    /// 把用量计数对齐到 `other`。裁决用的活覆盖集只现算区间，用量得从记账里带过来——
    /// 「每 path 最多读入多少字符」是会话级预算，不随内容消失而重置。
    pub fn adopt_usage(&mut self, other: &CoverageSet) {
        self.chars = other.chars;
    }

    pub fn format_covered(&self) -> String {
        if self.intervals.is_empty() {
            return "(none)".into();
        }
        self.intervals
            .iter()
            .map(|(s, e)| format!("L{s}–L{e}"))
            .collect::<Vec<_>>()
            .join(" ∪ ")
    }

    fn contains_range(&self, start: u32, end: u32) -> bool {
        self.intervals.iter().any(|(s, e)| *s <= start && end <= *e)
    }

    fn intersects(&self, start: u32, end: u32) -> bool {
        self.intervals.iter().any(|(s, e)| *s <= end && start <= *e)
    }

    fn interval_starting_at(&self, start: u32) -> Option<(u32, u32)> {
        self.intervals.iter().copied().find(|(s, _)| *s == start)
    }

    fn max_end_before(&self, start: u32) -> Option<u32> {
        self.intervals
            .iter()
            .filter(|(_, e)| *e < start)
            .map(|(_, e)| *e)
            .max()
    }
}

/// 请求 `[start, end]`（闭区间，1-based）相对并集的计划。
///
/// `max_chars` 是本 session 该 path 的累计读入字符预算；`0` = 不熔断。
pub fn plan_read(set: &CoverageSet, start: u32, end: u32, max_chars: u64) -> CoveragePlan {
    if start == 0 || end < start {
        return CoveragePlan::Proceed;
    }
    let covered = set.format_covered();
    if set.contains_range(start, end) {
        return CoveragePlan::ReturnOverlap { covered };
    }
    if max_chars > 0 && set.chars() >= max_chars {
        return CoveragePlan::Tripwire { covered };
    }
    if let Some((_, iv_end)) = set.interval_starting_at(start) {
        if iv_end < end {
            let suffix = iv_end.saturating_add(1);
            if !set.intersects(suffix, end) {
                return CoveragePlan::ProceedUnread { start: suffix, end };
            }
        }
    }
    if let Some(prev_end) = set.max_end_before(start) {
        if start == prev_end.saturating_add(1) && !set.intersects(start, end) {
            return CoveragePlan::Proceed;
        }
    }
    if set.intersects(start, end) {
        return CoveragePlan::ReturnOverlap { covered };
    }
    CoveragePlan::Proceed
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 记一条读记录 + 它的字符用量。
    fn record(set: &mut CoverageSet, start: u32, end: u32, chars: usize) {
        set.record(start, end);
        set.record_usage(chars);
    }

    #[test]
    fn slide_inside_first_page_returns() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 60, 600);
        match plan_read(&set, 2, 5, 200_000) {
            CoveragePlan::ReturnOverlap { covered } => {
                assert!(covered.contains("L1–L60"));
            }
            other => panic!("expected ReturnOverlap, got {other:?}"),
        }
    }

    #[test]
    fn hole_between_ranges_proceeds() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 80, 1_000);
        record(&mut set, 200, 280, 1_000);
        assert!(matches!(
            plan_read(&set, 90, 150, 200_000),
            CoveragePlan::Proceed
        ));
    }

    #[test]
    fn char_budget_trips_on_fresh_lines() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 200, 1_000);
        record(&mut set, 201, 400, 1_000);
        record(&mut set, 401, 600, 1_000);
        // 累计 3000 字符，预算 3000：即使请求的是全新行也要熔断。
        match plan_read(&set, 601, 800, 3_000) {
            CoveragePlan::Tripwire { covered } => {
                assert!(covered.contains("L1–L600") || covered.contains("L401–L600"));
            }
            other => panic!("expected Tripwire, got {other:?}"),
        }
    }

    #[test]
    fn budget_is_volume_not_attempt_count() {
        let mut set = CoverageSet::default();
        // 读了很多次但每次都很小：按次数早该熔断，按体积则不该。
        for i in 0..50u32 {
            let start = i * 10 + 1;
            record(&mut set, start, start + 9, 100);
        }
        assert!(matches!(
            plan_read(&set, 1_000, 1_100, 200_000),
            CoveragePlan::Proceed
        ));
    }

    #[test]
    fn zero_budget_never_trips() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 200, 10_000_000);
        assert!(matches!(
            plan_read(&set, 201, 400, 0),
            CoveragePlan::Proceed
        ));
    }

    #[test]
    fn same_start_extend_is_unread_suffix() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 158, 1_000);
        match plan_read(&set, 1, 200, 200_000) {
            CoveragePlan::ProceedUnread { start, end } => {
                assert_eq!(start, 159);
                assert_eq!(end, 200);
            }
            other => panic!("expected ProceedUnread, got {other:?}"),
        }
    }

    #[test]
    fn mixed_overlap_not_same_start_returns() {
        let mut set = CoverageSet::default();
        record(&mut set, 1, 80, 1_000);
        match plan_read(&set, 70, 100, 200_000) {
            CoveragePlan::ReturnOverlap { .. } => {}
            other => panic!("expected ReturnOverlap, got {other:?}"),
        }
    }
}
