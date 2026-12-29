//! L2：编辑器选区注入（`ContextHints.selections`）。
//!
//! 选区是用户最直接的意图信号，因此整段注入而不是骨架化；预算不足时只列出位置
//! （路径 + 行范围），让模型按需 `read_file`。文本为空的选区（CLI `--selection`）从磁盘按
//! 行范围读取，路径经 `resolve_in_workspace` 校验；非法行号 / 越界路径只标注不注入，
//! 不让整个 Run 失败——上下文是辅助信息，不是前置条件。

use std::path::Path;

use laji_core::ports::checkpoint::AttachmentVersions;
use laji_core::resolve_in_workspace;

/// 一段编辑器选区；与 protobuf `Selection` 字段一一对应。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Selection {
    /// 相对 workspace 的路径。
    pub path: String,
    /// 1-based，含。
    pub start_line: u32,
    pub end_line: u32,
    /// 选区文本；空 = 从磁盘读取 `[start_line, end_line]`。
    pub text: String,
}

impl Selection {
    /// 行范围合法：起止均 ≥ 1 且 start ≤ end。
    pub fn range_valid(&self) -> bool {
        self.start_line >= 1 && self.end_line >= self.start_line
    }

    pub fn range_label(&self) -> String {
        if self.start_line == self.end_line {
            format!("L{}", self.start_line)
        } else {
            format!("L{}-L{}", self.start_line, self.end_line)
        }
    }
}

/// 渲染选区段。`budget_chars` 为本层实际可用字符数（已经过总预算分配器）。
pub fn render(workspace: &Path, selections: &[Selection], budget_chars: usize) -> String {
    render_with_versions(
        workspace,
        selections,
        budget_chars,
        &AttachmentVersions::default(),
    )
}

pub(crate) fn render_with_versions(
    workspace: &Path,
    selections: &[Selection],
    budget_chars: usize,
    versions: &AttachmentVersions,
) -> String {
    let mut out = String::from("# Code selected in the editor\n");
    let mut remaining = budget_chars;
    for s in selections {
        if !s.range_valid() {
            out.push_str(&format!(
                "\n- `{}` ({}): not included (invalid line range)\n",
                s.path,
                s.range_label()
            ));
            continue;
        }
        let (text, disk) = if s.text.is_empty() {
            match read_lines(workspace, s) {
                Ok((text, path, bytes)) => (text, Some((path, bytes))),
                Err(reason) => {
                    out.push_str(&format!(
                        "\n- `{}` ({}): not included ({reason})\n",
                        s.path,
                        s.range_label()
                    ));
                    continue;
                }
            }
        } else {
            (s.text.clone(), None)
        };
        if remaining == 0 || text.len() > remaining {
            out.push_str(&format!(
                "\n- `{}` ({}): {} chars; selection budget exhausted, read on demand\n",
                s.path,
                s.range_label(),
                text.len()
            ));
            continue;
        }
        // Use the same bytes that produced these lines. Reopening by path
        // here could accidentally authorize a newer version.
        if let Some((path, bytes)) = disk {
            versions.record(&path, &bytes);
        } else if let Ok(path) = resolve_in_workspace(workspace, &s.path) {
            versions.require_read_if_present(&path);
        }
        remaining -= text.len();
        let fence = fence_for(&text);
        let lang = Path::new(&s.path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        out.push_str(&format!(
            "\n## `{}` ({})\n{fence}{lang}\n{text}\n{fence}\n",
            s.path,
            s.range_label()
        ));
    }
    out.trim_end().to_string()
}

/// 从磁盘读取 `[start_line, end_line]`；行号超出文件长度按实际截止。
fn read_lines(
    workspace: &Path,
    s: &Selection,
) -> Result<(String, std::path::PathBuf, Vec<u8>), String> {
    let resolved = resolve_in_workspace(workspace, &s.path).map_err(|e| e.to_string())?;
    if !resolved.is_file() {
        return Err("file not found".into());
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("cannot read: {e}"))?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err("binary file".into());
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text
        .lines()
        .skip(s.start_line as usize - 1)
        .take((s.end_line - s.start_line) as usize + 1)
        .collect();
    if lines.is_empty() {
        return Err("line range beyond end of file".into());
    }
    Ok((lines.join("\n"), resolved, bytes))
}

/// 选区本身可能含 ``` ，围栏取「最长反引号串 + 1」且不少于 3 个。
fn fence_for(text: &str) -> String {
    let mut best = 0usize;
    let mut cur = 0usize;
    for c in text.chars() {
        if c == '`' {
            cur += 1;
            best = best.max(cur);
        } else {
            cur = 0;
        }
    }
    "`".repeat((best + 1).max(3))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sel(path: &str, start: u32, end: u32, text: &str) -> Selection {
        Selection {
            path: path.into(),
            start_line: start,
            end_line: end,
            text: text.into(),
        }
    }

    #[test]
    fn displayed_selections_guard_the_version_until_a_complete_reread() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        let f = ws.join("f.py");
        std::fs::write(&f, b"one\ntwo\n").unwrap();
        let versions = AttachmentVersions::default();
        render_with_versions(&ws, &[sel("f.py", 1, 1, "")], 1, &versions);
        assert!(!versions.tracks(&f));
        render_with_versions(&ws, &[sel("f.py", 1, 1, "")], 100, &versions);
        assert!(versions.matches(&f, Some(b"one\ntwo\n")));
        let changed = b"one\nnew\n";
        assert!(!versions.matches(&f, Some(changed)));
        versions.observe_page(&f, changed, 1, 1, 2);
        assert!(!versions.matches(&f, Some(changed)));
        versions.observe_page(&f, changed, 2, 2, 2);
        assert!(versions.matches(&f, Some(changed)));
        let inline = AttachmentVersions::default();
        render_with_versions(&ws, &[sel("f.py", 1, 1, "unsaved")], 100, &inline);
        assert!(!inline.matches(&f, Some(b"one\ntwo\n")));
        inline.observe_page(&f, changed, 1, 2, 2);
        assert!(inline.matches(&f, Some(changed)));
    }

    #[test]
    fn inline_text_is_fenced_with_location_header() {
        let tmp = tempfile::tempdir().unwrap();
        let s = render(
            tmp.path(),
            &[sel("src/a.rs", 3, 5, "fn a() {}\n```\nx")],
            10_000,
        );
        assert!(s.contains("## `src/a.rs` (L3-L5)"));
        assert!(s.contains("````rs\nfn a() {}\n```\nx\n````"), "{s}");
    }

    #[test]
    fn empty_text_reads_lines_from_disk_inside_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        std::fs::write(ws.join("f.py"), "l1\nl2\nl3\nl4\n").unwrap();
        let s = render(&ws, &[sel("f.py", 2, 3, "")], 10_000);
        assert!(s.contains("```py\nl2\nl3\n```"), "{s}");
        let beyond = render(&ws, &[sel("f.py", 2, 99, "")], 10_000);
        assert!(
            beyond.contains("l2\nl3\nl4"),
            "range clipped to file end: {beyond}"
        );
        let missing = render(&ws, &[sel("nope.py", 1, 1, "")], 10_000);
        assert!(missing.contains("not included (file not found)"));
        let escape = render(&ws, &[sel("../etc/passwd", 1, 1, "")], 10_000);
        assert!(escape.contains("not included ("), "{escape}");
        assert!(!escape.contains("root:"));
    }

    #[test]
    fn invalid_range_and_budget_fall_back_to_location_only() {
        let tmp = tempfile::tempdir().unwrap();
        let s = render(
            tmp.path(),
            &[sel("a.rs", 0, 3, "x"), sel("a.rs", 5, 2, "y")],
            10_000,
        );
        assert_eq!(s.matches("invalid line range").count(), 2);
        let tight = render(
            tmp.path(),
            &[sel("a.rs", 1, 1, "abc"), sel("b.rs", 1, 1, "defgh")],
            4,
        );
        assert!(tight.contains("```rs\nabc\n```"));
        assert!(tight.contains("`b.rs` (L1): 5 chars; selection budget exhausted"));
    }
}
