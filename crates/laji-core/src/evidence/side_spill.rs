//! Side 通道 spill 路径与进模型短引用（纯函数）。

use serde_json::Value;

pub use crate::workspace_agent::{
    is_tool_results_artifact_rel_path, LEGACY_TOOL_RESULTS_SUBDIR, TOOL_RESULTS_SUBDIR,
};

pub const READ_TOOL_ARTIFACT: &str = "builtin:read_tool_artifact";

/// Side spill 落盘扩展名（旧 spill 为 `.txt`，`read_tool_artifact` 仍可读）。
pub const SPILL_ARTIFACT_EXT: &str = "json";

pub fn spill_relative_path(session_root: &str, call_id: &str) -> String {
    format!("{TOOL_RESULTS_SUBDIR}/{session_root}/{call_id}.{SPILL_ARTIFACT_EXT}")
}

/// 若 `body` 为合法 JSON，pretty 后写入（便于 `grep` / 按行 `read_file`）；否则原样保留。
pub fn format_spill_body(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return body.to_string();
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(v) => match serde_json::to_string_pretty(&v) {
            Ok(pretty) => format!("{pretty}\n"),
            Err(_) => body.to_string(),
        },
        Err(_) => body.to_string(),
    }
}

/// 进 LLM 的 spill 引用：预览 + 路径 + 恢复说明。
pub fn format_spill_reference(
    rel_path: &str,
    total_bytes: usize,
    full_text: &str,
    preview_bytes: usize,
) -> String {
    let preview = preview_slice(full_text, preview_bytes);
    format!(
        "[side output persisted: {total_bytes} bytes total]\n\
         artifact: {rel_path}\n\
         preview:\n{preview}\n\
         recovery: use `{READ_TOOL_ARTIFACT}` with path \"{rel_path}\", char `offset` / `limit`, \
         or `read_file` by line when the artifact is pretty JSON. \
         Do not use shell to copy workspace sources into tool-results.\n"
    )
}

/// 超长预览截断：头 + 尾，再从被省略的中段补抽疑似错误行（Aider 路线）。
///
/// 纯取头部对「结论落在末尾」的报告 / 日志最不友好；头尾各占一半预算，
/// 关键行另占四分之一预算。总长会略超 `max_bytes`（标记行与关键行块），这是刻意的：
/// 预览是给人/模型看的线索，不是精确配额。
fn preview_slice(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let head_budget = max_bytes / 2;
    let tail_budget = max_bytes.saturating_sub(head_budget);
    let head_end = floor_char_boundary(s, head_budget);
    let tail_start = ceil_char_boundary(s, s.len().saturating_sub(tail_budget)).max(head_end);
    let omitted = tail_start.saturating_sub(head_end);
    let mut out = String::new();
    out.push_str(&s[..head_end]);
    out.push_str(&format!(
        "\n… ({omitted} bytes omitted; {max_bytes} byte head+tail preview; full body on disk)"
    ));
    let keys = key_lines(&s[head_end..tail_start], max_bytes / 4);
    if !keys.is_empty() {
        out.push_str("\n[key lines from omitted middle]\n");
        out.push_str(&keys);
    }
    out.push('\n');
    out.push_str(&s[tail_start..]);
    out
}

/// 中段里疑似错误 / 失败的行（大小写不敏感）。
const KEY_LINE_MARKERS: &[&str] = &[
    "error",
    "panic",
    "failed",
    "fail ",
    "exception",
    "traceback",
    "assert",
    "denied",
    "fatal",
];
/// 关键行条数上限。
const KEY_LINE_MAX: usize = 8;
/// 单条关键行保留的最大字节数。
const KEY_LINE_MAX_BYTES: usize = 240;

/// Prefer concrete diagnostics over test names that merely contain "error".
pub fn is_failure_diagnostic(line: &str) -> bool {
    let text = line.trim();
    text.starts_with("error:")
        || text.starts_with("error[")
        || text.starts_with("fatal:")
        || text.contains(" panicked at ")
        || text.starts_with("assertion failed")
        || text.starts_with("left:")
        || text.starts_with("right:")
        || text.starts_with("Expected:")
        || text.starts_with("Received:")
        || text.starts_with("E   ") && text.contains(':')
        || text.split_once(':').is_some_and(|(kind, _)| {
            !kind.contains(char::is_whitespace)
                && (kind.ends_with("Error") || kind.ends_with("Exception"))
        })
}

fn key_lines(middle: &str, budget: usize) -> String {
    if middle.is_empty() || budget == 0 {
        return String::new();
    }
    let mut used = 0;
    let mut taken = Vec::with_capacity(KEY_LINE_MAX);
    // Reserve the small middle preview for distinct errors before falling
    // back to broad marker matches. Bound retained state even for huge logs.
    for diagnostics_only in [true, false] {
        for (i, line) in middle.lines().enumerate() {
            if taken.len() == KEY_LINE_MAX || used >= budget {
                break;
            }
            if diagnostics_only {
                if !is_failure_diagnostic(line) {
                    continue;
                }
            } else {
                let lower = line.to_ascii_lowercase();
                if !KEY_LINE_MARKERS.iter().any(|m| lower.contains(m)) {
                    continue;
                }
            }
            let line = line.trim_end();
            let line = &line[..floor_char_boundary(line, KEY_LINE_MAX_BYTES)];
            if used + line.len() + 1 > budget || taken.iter().any(|&(_, text)| text == line) {
                continue;
            }
            taken.push((i, line));
            used += line.len() + 1;
        }
    }
    taken.sort_unstable_by_key(|&(i, _)| i);
    taken
        .into_iter()
        .map(|(_, text)| text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    if i > s.len() {
        i = s.len();
    }
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spill_path_includes_session_and_call() {
        let p = spill_relative_path("sess-1", "call-9");
        assert_eq!(p, ".laji/tool-results/sess-1/call-9.json");
    }

    #[test]
    fn format_spill_body_pretty_json() {
        let out = format_spill_body(r#"{"a":1,"items":[2,3]}"#);
        assert!(out.contains('\n'));
        assert!(out.contains("\"a\": 1"));
    }

    #[test]
    fn format_spill_body_non_json_unchanged() {
        let log = "line1\nline2\n";
        assert_eq!(format_spill_body(log), log);
    }

    #[test]
    fn format_spill_reference_includes_preview() {
        let msg = format_spill_reference(".laji/tool-results/s/c.json", 100_000, "hello", 10);
        assert!(msg.contains("persisted: 100000 bytes"));
        assert!(msg.contains("read_tool_artifact"));
    }

    #[test]
    fn long_preview_keeps_head_tail_and_key_lines() {
        let mut body = String::from("START-OF-BODY\n");
        for i in 0..400 {
            body.push_str(&format!("filler line {i}\n"));
        }
        body.push_str("ERROR something exploded in the middle\n");
        for i in 0..400 {
            body.push_str(&format!("more filler {i}\n"));
        }
        body.push_str("END-OF-BODY\n");
        let msg = format_spill_reference(".laji/tool-results/s/c.json", body.len(), &body, 256);
        assert!(msg.contains("START-OF-BODY"), "head must survive");
        assert!(msg.contains("END-OF-BODY"), "tail must survive");
        assert!(msg.contains("head+tail preview"));
        assert!(
            msg.contains("ERROR something exploded"),
            "key line from omitted middle must be surfaced: {msg}"
        );
    }

    #[test]
    fn distinct_diagnostics_survive_repetitive_spill_output() {
        let body = format!(
            "exit_code=1\n{}{}{}E   ValueError: 非法参数\n{}",
            "progress ".repeat(300),
            "FAILED test_foo.py::test_error_case\n".repeat(30),
            "E   TypeError: bad argument\n".repeat(50),
            "progress ".repeat(300),
        );
        let preview = preview_slice(&body, 1024);
        assert_eq!(preview.matches("TypeError: bad argument").count(), 1);
        assert!(preview.contains("ValueError: 非法参数"));
    }

    #[test]
    fn preview_short_body_is_untouched() {
        let msg = format_spill_reference(".laji/tool-results/s/c.json", 5, "short", 64);
        assert!(msg.contains("short"));
        assert!(!msg.contains("head+tail preview"));
    }
}
