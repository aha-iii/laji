//! L1 显式附件：用户 `--file` / `@path` 的内容注入。
//!
//! 预算策略：单文件超 `attachment_file_chars` 只注入头部并标注；合计超
//! `attachments_total_chars` 后剩余文件仅列路径。目录与不存在的路径只列出并说明。
//!
//! **图片**（`image/*`）不在此注入 — 由 Media Plane 走 Vision parts。

use std::path::Path;

use laji_core::resolve_in_workspace;
use laji_media::classify_path;

use laji_core::MediaKind;

/// `file_cap`：单文件上限；`total_cap`：本次分配到 L2 的合计上限（已经过总预算分配器）。
pub fn render(workspace: &Path, paths: &[String], file_cap: usize, total_cap: usize) -> String {
    let mut out = String::from("# User-attached files\n");
    let mut remaining = total_cap;

    for p in paths {
        if matches!(
            classify_path(workspace, p, None),
            Ok(MediaKind::Image { .. })
        ) {
            out.push_str(&format!(
                "\n- `{p}`: image (vision attachment; not inlined as text)\n"
            ));
            continue;
        }
        let resolved = match resolve_in_workspace(workspace, p) {
            Ok(r) => r,
            Err(e) => {
                out.push_str(&format!("\n- `{p}`: not included ({e})\n"));
                continue;
            }
        };
        if !resolved.exists() {
            out.push_str(&format!("\n- `{p}`: not included (file not found)\n"));
            continue;
        }
        if resolved.is_dir() {
            out.push_str(&format!(
                "\n- `{p}/` (directory; use builtin:list_dir to explore)\n"
            ));
            continue;
        }
        let bytes = match std::fs::read(&resolved) {
            Ok(b) => b,
            Err(e) => {
                out.push_str(&format!("\n- `{p}`: cannot read ({e})\n"));
                continue;
            }
        };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            out.push_str(&format!(
                "\n- `{p}`: binary ({} bytes), not included\n",
                bytes.len()
            ));
            continue;
        }
        if remaining == 0 {
            out.push_str(&format!(
                "\n- `{p}` ({} bytes; attachment budget exhausted, read on demand)\n",
                bytes.len()
            ));
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let text_chars = text.chars().count();
        let cap = file_cap.min(remaining);
        let (body, body_chars, truncated) = if text_chars > cap {
            let cut = text
                .char_indices()
                .nth(cap)
                .map(|(idx, _)| idx)
                .unwrap_or(text.len());
            (&text[..cut], cap, true)
        } else {
            (&text[..], text_chars, false)
        };
        remaining -= body_chars;
        let lang = resolved.extension().and_then(|e| e.to_str()).unwrap_or("");
        out.push_str(&format!("\n## `{p}`\n```{lang}\n{body}\n```\n"));
        if truncated {
            out.push_str(&format!(
                "[... truncated at {} of {} chars; use builtin:read_file with offset for the rest ...]\n",
                body_chars,
                text_chars
            ));
        }
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_content_within_budget_and_lists_rest() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        std::fs::write(ws.join("a.rs"), "fn a() {}").unwrap();
        std::fs::write(ws.join("b.rs"), "x".repeat(5000)).unwrap();
        std::fs::write(ws.join("c.rs"), "fn c() {}").unwrap();
        let s = render(
            &ws,
            &[
                "a.rs".into(),
                "b.rs".into(),
                "c.rs".into(),
                "missing.rs".into(),
            ],
            1000,
            1005,
        );
        assert!(s.contains("fn a() {}"));
        assert!(s.contains("truncated at"));
        assert!(s.contains("budget exhausted"));
        assert!(s.contains("missing.rs`: not included"));
    }
}
