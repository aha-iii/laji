//! Read Contract · Coverage 接线：按 session 持有 `CoverageSet`，区间只调 `plan_read`。

use std::collections::HashMap;
use std::sync::RwLock;

use laji_core::{
    plan_read, CoveragePlan, CoverageSet, ToolInvocationResult, DEFAULT_READ_LIMIT,
    DEFAULT_READ_MAX_CHARS_PER_PATH,
};
use serde::Deserialize;

use crate::read_content_cache::ReadVersion;
use crate::session_tool_cache::SessionToolCache;

const READ_FILE: &str = "builtin:read_file";

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct ReadRangeKey {
    workspace: String,
    session_root: String,
    path: String,
}

#[derive(Debug, Clone, Default)]
struct ReadRangeState {
    /// 历史区间：cite 与工具读的并集。不随内容消失而收缩——`path_has_coverage`（写前门）问的是
    /// 「本会话是否见过这个文件」，那是历史事实，不是内容是否在手。
    coverage: CoverageSet,
    /// cite 区间：载体是提示里的引用，仍在会话中，可以安全短路。
    seeded: CoverageSet,
    seeded_version: Option<ReadVersion>,
    /// 工具读记录：能否短路要看内容此刻还在不在（缓存条目活着且仍切得出这些行）。
    reads: Vec<ReadRecord>,
}

#[derive(Debug, Clone)]
struct ReadRecord {
    args_json: String,
    start: u32,
    end: u32,
}

pub struct ReadOverlapTracker {
    ranges: RwLock<HashMap<ReadRangeKey, ReadRangeState>>,
    /// 本 session 每 path 的累计读入字符预算；`0` = 不熔断。
    max_chars: u64,
}

impl Default for ReadOverlapTracker {
    fn default() -> Self {
        Self::new(DEFAULT_READ_MAX_CHARS_PER_PATH as u64)
    }
}

impl std::fmt::Debug for ReadOverlapTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReadOverlapTracker")
            .field("max_chars", &self.max_chars)
            .finish()
    }
}

/// 此刻仍可材料化的覆盖：cite 区间，加上缓存里还活着且仍切得出那些行的工具读区间。
///
/// 工具读的区间一律从活的回执现算，不沿用记账——旧读被折叠、缓存条目被淘汰、回执被截断，
/// 都会自动表现为「这里没覆盖」，于是回到读盘。
fn live_coverage(
    cache: &SessionToolCache,
    workspace: &str,
    session_root: &str,
    state: &ReadRangeState,
    seeded: &CoverageSet,
) -> CoverageSet {
    let mut live = seeded.clone();
    for read in &state.reads {
        let Some(hit) = cache.get(workspace, session_root, READ_FILE, &read.args_json) else {
            continue;
        };
        if let Some((start, end)) = output_line_bounds(&hit.output) {
            live.record(start, end);
        }
    }
    live.adopt_usage(&state.coverage);
    live
}

/// 找一个能单独切出 `[start, end]` 的读。找不到就不能短路——并集覆盖不等于某个回执里真有这段。
fn covering_read_args(
    cache: &SessionToolCache,
    workspace: &str,
    session_root: &str,
    state: &ReadRangeState,
    start: u32,
    end: u32,
) -> Option<String> {
    state.reads.iter().find_map(|read| {
        // 记账里就不包含这段，先挡一刀：能切出来的必定在记账区间内。
        if !(read.start <= start && end <= read.end) {
            return None;
        }
        let hit = cache.get(workspace, session_root, READ_FILE, &read.args_json)?;
        let (s, e) = output_line_bounds(&hit.output)?;
        (s <= start && end <= e).then(|| read.args_json.clone())
    })
}

impl ReadOverlapTracker {
    pub fn new(max_chars: u64) -> Self {
        Self {
            ranges: RwLock::new(HashMap::new()),
            max_chars,
        }
    }

    pub fn plan_read(
        &self,
        cache: &SessionToolCache,
        workspace: &str,
        session_root: &str,
        arguments_json: &str,
    ) -> ReadOverlapPlan {
        let Ok(args) = parse_read_args(arguments_json) else {
            return ReadOverlapPlan::Proceed;
        };
        let path = normalize_path(&args.path);
        if path.is_empty() {
            return ReadOverlapPlan::Proceed;
        }
        let req = ReadRange {
            start: args.offset.unwrap_or(1).max(1),
            limit: args.limit.unwrap_or(DEFAULT_READ_LIMIT).max(1),
        };
        let key = ReadRangeKey {
            workspace: workspace.to_string(),
            session_root: session_root.to_string(),
            path: path.clone(),
        };
        let Ok(map) = self.ranges.read() else {
            return ReadOverlapPlan::Proceed;
        };
        let Some(state) = map.get(&key) else {
            return ReadOverlapPlan::Proceed;
        };
        let req_end = req.end_inclusive();
        // Retain historical coverage for the write guard. A citation can
        // suppress a disk read only while the file is still the same version.
        let empty = CoverageSet::default();
        let seeded = if state.seeded.is_empty()
            || state.seeded_version == ReadVersion::for_path(workspace.as_ref(), &args.path)
        {
            &state.seeded
        } else {
            &empty
        };
        let live = live_coverage(cache, workspace, session_root, state, seeded);
        match plan_read(&live, req.start, req_end, self.max_chars) {
            CoveragePlan::Proceed => ReadOverlapPlan::Proceed,
            CoveragePlan::ProceedUnread { start, end } => {
                let prior = covering_read_args(cache, workspace, session_root, state, req.start, start - 1);
                if let Some(hit) = prior.and_then(|args| cache.get(workspace, session_root, READ_FILE, &args)) {
                    let tail_limit = end.saturating_sub(start).saturating_add(1);
                    let tail_args = serde_json::json!({
                        "path": args.path,
                        "offset": start,
                        "limit": tail_limit,
                    });
                    return ReadOverlapPlan::Extend {
                        prefix: hit.output.clone(),
                        args_json: tail_args.to_string(),
                    };
                }
                ReadOverlapPlan::Proceed
            }
            CoveragePlan::ReturnOverlap { covered } => {
                if let Some(args_json) =
                    covering_read_args(cache, workspace, session_root, state, req.start, req_end)
                {
                    return return_covered(
                        cache,
                        workspace,
                        session_root,
                        &path,
                        &covered,
                        &args_json,
                        req.start,
                        req_end,
                    );
                }
                // 区间落在提示里的引用上也算真覆盖；两类都说不通就当作没覆盖，回读盘。
                if matches!(
                    plan_read(seeded, req.start, req_end, 0),
                    CoveragePlan::ReturnOverlap { .. }
                ) {
                    return ReadOverlapPlan::Return(ok_result(format!(
                        "Already have `{path}` covered {covered}."
                    )));
                }
                ReadOverlapPlan::Proceed
            }
            CoveragePlan::Tripwire { covered } => ReadOverlapPlan::Return(ok_result(format!(
                "Already have `{path}` covered {covered} \
                 (read_max_chars_per_path={} reached for this session).\n\
                 Next: request an uncovered range with a different `offset`/`limit`, \
                 use `grep`/`glob` to jump straight to the target lines, \
                 or raise `[context] read_max_chars_per_path` (0 = no tripwire) and restart the daemon.",
                self.max_chars
            ))),
        }
    }

    pub fn record_read(
        &self,
        workspace: &str,
        session_root: &str,
        arguments_json: &str,
        output: &str,
    ) {
        let Ok(args) = parse_read_args(arguments_json) else {
            return;
        };
        let path = normalize_path(&args.path);
        if path.is_empty() {
            return;
        }
        let Some((start, end)) = output_line_bounds(output) else {
            return;
        };
        let key = ReadRangeKey {
            workspace: workspace.to_string(),
            session_root: session_root.to_string(),
            path,
        };
        let Ok(mut map) = self.ranges.write() else {
            return;
        };
        let state = map.entry(key).or_default();
        state.coverage.record(start, end);
        if !state.reads.iter().any(|r| r.args_json == arguments_json) {
            state.reads.push(ReadRecord {
                args_json: arguments_json.to_string(),
                start,
                end,
            });
        }
        state.coverage.record_usage(output.chars().count());
    }

    pub fn invalidate_session(&self, workspace: &str, session_root: &str) {
        let Ok(mut map) = self.ranges.write() else {
            return;
        };
        map.retain(|k, _| k.workspace != workspace || k.session_root != session_root);
    }

    pub fn invalidate_path(&self, workspace: &str, session_root: &str, path: &str) {
        let key = ReadRangeKey {
            workspace: workspace.to_string(),
            session_root: session_root.to_string(),
            path: normalize_path(path),
        };
        if let Ok(mut map) = self.ranges.write() {
            map.remove(&key);
        }
    }

    /// Cite（`@` / 选区）并入覆盖并集；不计入 read_file 页数熔断。
    pub fn record_cite(
        &self,
        workspace: &str,
        session_root: &str,
        path: &str,
        start_line: u32,
        end_line: u32,
    ) {
        if start_line == 0 || end_line < start_line {
            return;
        }
        let key = ReadRangeKey {
            workspace: workspace.to_string(),
            session_root: session_root.to_string(),
            path: normalize_path(path),
        };
        let version = ReadVersion::for_path(workspace.as_ref(), path);
        let Ok(mut map) = self.ranges.write() else {
            return;
        };
        let state = map.entry(key).or_default();
        if state.seeded_version != version {
            state.seeded.clear();
            state.seeded_version = version;
        }
        state.coverage.record(start_line, end_line);
        state.seeded.record(start_line, end_line);
    }

    /// 本会话是否已有该 path 的 Page/Cite 覆盖（任意区间非空）。
    pub fn path_has_coverage(&self, workspace: &str, session_root: &str, path: &str) -> bool {
        let key = ReadRangeKey {
            workspace: workspace.to_string(),
            session_root: session_root.to_string(),
            path: normalize_path(path),
        };
        let Ok(map) = self.ranges.read() else {
            return false;
        };
        map.get(&key).is_some_and(|s| !s.coverage.is_empty())
    }
}

#[derive(Debug)]
pub enum ReadOverlapPlan {
    Proceed,
    Return(ToolInvocationResult),
    Extend { prefix: String, args_json: String },
}

fn return_covered(
    cache: &SessionToolCache,
    workspace: &str,
    session_root: &str,
    path: &str,
    covered: &str,
    last_args: &str,
    req_start: u32,
    req_end: u32,
) -> ReadOverlapPlan {
    if let Some(hit) = cache.get(workspace, session_root, READ_FILE, last_args) {
        if let Some(slice) = slice_read_output(&hit.output, req_start, req_end) {
            return ReadOverlapPlan::Return(ok_result(slice));
        }
    }
    ReadOverlapPlan::Return(ok_result(format!(
        "Already have `{path}` covered {covered}."
    )))
}

#[derive(Debug, Deserialize)]
struct ReadArgs {
    path: String,
    #[serde(default)]
    offset: Option<u32>,
    #[serde(default)]
    limit: Option<u32>,
}

struct ReadRange {
    start: u32,
    limit: u32,
}

impl ReadRange {
    fn end_inclusive(&self) -> u32 {
        self.start.saturating_add(self.limit).saturating_sub(1)
    }
}

fn parse_read_args(arguments_json: &str) -> Result<ReadArgs, ()> {
    serde_json::from_str(arguments_json).map_err(|_| ())
}

fn normalize_path(path: &str) -> String {
    path.trim().replace('\\', "/")
}

fn output_line_bounds(output: &str) -> Option<(u32, u32)> {
    let mut min: Option<u32> = None;
    let mut max: Option<u32> = None;
    for line in output.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.split('|').next() else {
            continue;
        };
        if let Ok(n) = rest.trim().parse::<u32>() {
            min = Some(min.map_or(n, |m| m.min(n)));
            max = Some(max.map_or(n, |m| m.max(n)));
        }
    }
    match (min, max) {
        (Some(a), Some(b)) => Some((a, b)),
        _ => None,
    }
}

fn slice_read_output(output: &str, start: u32, end: u32) -> Option<String> {
    let mut rows = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        let Some((num_str, rest)) = trimmed.split_once('|') else {
            continue;
        };
        let Ok(n) = num_str.trim().parse::<u32>() else {
            continue;
        };
        if n >= start && n <= end {
            rows.push(format!("{n}|{rest}"));
        }
    }
    if rows.is_empty() {
        return None;
    }
    Some(rows.join("\n"))
}

pub fn merge_read_outputs(prefix: &str, tail: &str) -> String {
    let mut out = prefix.trim_end().to_string();
    if !tail.trim().is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(tail.trim_start());
    }
    out
}

fn ok_result(output: String) -> ToolInvocationResult {
    ToolInvocationResult {
        ok: true,
        output_bytes: output.len() as u32,
        output,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_tool_cache::SessionToolCache;

    fn numbered(start: u32, end: u32) -> String {
        (start..=end)
            .map(|n| format!("{n}|line {n}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn returns_cached_subset_for_overlapping_read() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args158 = r#"{"path":"doc/SKILL.md","offset":1,"limit":158}"#;
        let body = "1|line one\n2|line two\n158|line last";
        cache.put(
            ws,
            session,
            READ_FILE,
            args158,
            &ok_result(body.to_string()),
        );
        tracker.record_read(ws, session, args158, body);
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"doc/SKILL.md","offset":1,"limit":158}"#,
        );
        match plan {
            ReadOverlapPlan::Return(r) => assert!(r.output.contains("line one")),
            _ => panic!("expected cached return"),
        }
    }

    #[test]
    fn subset_reread_proceeds_when_cache_misses() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args_full = r#"{"path":"src/Foo.java"}"#;
        let body = "1|a\n2|b\n25|c";
        tracker.record_read(ws, session, args_full, body);
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"src/Foo.java","offset":10,"limit":10}"#,
        );
        // 记账说「L1–L25 读过」，但回执已不在缓存里：短路会给出无正文的回执，必须回落读盘。
        match plan {
            ReadOverlapPlan::Proceed => {}
            other => panic!("content gone must re-read disk, got {other:?}"),
        }
    }

    #[test]
    fn extends_read_when_limit_grows() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args158 = r#"{"path":"doc/SKILL.md","offset":1,"limit":158}"#;
        let body = "1|a\n158|b";
        cache.put(
            ws,
            session,
            READ_FILE,
            args158,
            &ok_result(body.to_string()),
        );
        tracker.record_read(ws, session, args158, body);
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"doc/SKILL.md","offset":1,"limit":200}"#,
        );
        match plan {
            ReadOverlapPlan::Extend { prefix, args_json } => {
                assert!(prefix.contains("1|a"));
                assert!(args_json.contains("\"offset\":159"));
            }
            _ => panic!("expected extend plan"),
        }
    }

    #[test]
    fn slide_window_after_first_page_does_not_proceed() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args = r#"{"path":"rpc.java","offset":1,"limit":60}"#;
        let body = numbered(1, 60);
        tracker.record_read(ws, session, args, &body);
        // 短路的前提是回执还在：先把这一页放进缓存，才谈得上「滑动窗口不读盘」。
        cache.put(ws, session, READ_FILE, args, &ok_result(body.clone()));
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"rpc.java","offset":2,"limit":4}"#,
        );
        assert!(
            matches!(plan, ReadOverlapPlan::Return(_)),
            "slide must not Proceed"
        );
    }

    #[test]
    fn union_of_two_reads_does_not_short_circuit() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args_a = r#"{"path":"doc/A.md","offset":1,"limit":80}"#;
        let args_b = r#"{"path":"doc/A.md","offset":81,"limit":80}"#;
        let body_a = numbered(1, 80);
        let body_b = numbered(81, 160);
        cache.put(ws, session, READ_FILE, args_a, &ok_result(body_a.clone()));
        cache.put(ws, session, READ_FILE, args_b, &ok_result(body_b.clone()));
        tracker.record_read(ws, session, args_a, &body_a);
        tracker.record_read(ws, session, args_b, &body_b);
        // U = L1–L160 由两条回执拼成，但没有哪一条能单独切出 L1–L160：并集覆盖不等于内容在手。
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"doc/A.md","offset":1,"limit":160}"#,
        );
        match plan {
            ReadOverlapPlan::Proceed => {}
            other => panic!("union of two receipts must not short circuit, got {other:?}"),
        }
    }

    #[test]
    fn truncated_receipt_shrinks_live_coverage() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        let args = r#"{"path":"doc/B.md","offset":1,"limit":200}"#;
        tracker.record_read(ws, session, args, &numbered(1, 200));
        // 回执被剪枝截到只剩前 20 行：记账里还有 L1–L200，但手里只有 L1–L20。
        cache.put(ws, session, READ_FILE, args, &ok_result(numbered(1, 20)));
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"doc/B.md","offset":100,"limit":10}"#,
        );
        match plan {
            ReadOverlapPlan::Proceed => {}
            other => panic!("truncated receipt must not serve skipped lines, got {other:?}"),
        }
    }

    #[test]
    fn cite_merges_into_coverage_without_read_usage() {
        let tracker = ReadOverlapTracker::new(1);
        let ws = "/w";
        let session = "s1";
        tracker.record_cite(ws, session, "a.rs", 10, 20);
        assert!(tracker.path_has_coverage(ws, session, "a.rs"));
        let plan = tracker.plan_read(
            &SessionToolCache::new(true, 64),
            ws,
            session,
            r#"{"path":"a.rs","offset":10,"limit":11}"#,
        );
        assert!(matches!(plan, ReadOverlapPlan::Return(_)));
        let plan_unread_suffix = tracker.plan_read(
            &SessionToolCache::new(true, 64),
            ws,
            session,
            r#"{"path":"a.rs","offset":1,"limit":200}"#,
        );
        assert!(
            !matches!(
                &plan_unread_suffix,
                ReadOverlapPlan::Return(r) if r.output.contains("read_max_chars_per_path")
            ),
            "cite alone must not trip read_max_chars_per_path"
        );
    }

    #[test]
    fn read_budget_counts_chars_not_attempts() {
        let cache = SessionToolCache::new(true, 64);
        // 预算比单次读还小：两次通读累计即撞线。
        let tracker = ReadOverlapTracker::new(3_000);
        let ws = "/w";
        let session = "s1";
        let path = "big.java";
        for (off, start, end) in [(1u32, 1u32, 200u32), (201, 201, 400)] {
            let args = format!(r#"{{"path":"{path}","offset":{off},"limit":200}}"#);
            tracker.record_read(ws, session, &args, &numbered(start, end));
        }
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"big.java","offset":601,"limit":200}"#,
        );
        match plan {
            ReadOverlapPlan::Return(r) => {
                assert!(r.output.contains("read_max_chars_per_path"));
                assert!(r.output.contains("Next:"), "文案必须给出路: {}", r.output);
                assert!(!r.output.contains("call again"));
            }
            other => panic!("expected tripwire, got {other:?}"),
        }
    }

    #[test]
    fn zero_budget_disables_tripwire() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::new(0);
        let ws = "/w";
        let session = "s1";
        let args = r#"{"path":"big.java","offset":1,"limit":200}"#;
        tracker.record_read(ws, session, args, &numbered(1, 200));
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"big.java","offset":601,"limit":200}"#,
        );
        assert!(matches!(plan, ReadOverlapPlan::Proceed));
    }

    #[test]
    fn hole_between_ranges_proceeds() {
        let cache = SessionToolCache::new(true, 64);
        let tracker = ReadOverlapTracker::default();
        let ws = "/w";
        let session = "s1";
        tracker.record_read(
            ws,
            session,
            r#"{"path":"a.rs","offset":1,"limit":80}"#,
            &numbered(1, 80),
        );
        tracker.record_read(
            ws,
            session,
            r#"{"path":"a.rs","offset":200,"limit":81}"#,
            &numbered(200, 280),
        );
        let plan = tracker.plan_read(
            &cache,
            ws,
            session,
            r#"{"path":"a.rs","offset":90,"limit":61}"#,
        );
        assert!(matches!(plan, ReadOverlapPlan::Proceed));
    }
}
