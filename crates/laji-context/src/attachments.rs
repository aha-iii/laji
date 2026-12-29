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
    render_with_versions(workspace, paths, file_cap, total_cap, &Default::default())
}

pub(crate) fn render_with_versions(
    workspace: &Path,
    paths: &[String],
    file_cap: usize,
    total_cap: usize,
    versions: &laji_core::ports::checkpoint::AttachmentVersions,
) -> String {
    let mut out = String::new();
    let mut remaining = total_cap;

    for p in paths {
        let label = serde_json::to_string(p).expect("string serialization");
        out.push_str(&format!("\n# User-attached files: {label}\n"));
        if matches!(
            classify_path(workspace, p, None),
            Ok(MediaKind::Image { .. })
        ) {
            out.push_str(&format!(
                "\n- {label}: image (vision attachment; not inlined as text)\n"
            ));
            continue;
        }
        let resolved = match resolve_in_workspace(workspace, p) {
            Ok(r) => r,
            Err(e) => {
                let error = e.to_string().replace(['\r', '\n'], " ");
                out.push_str(&format!("\n- {label}: not included ({error})\n"));
                continue;
            }
        };
        if !resolved.exists() {
            out.push_str(&format!("\n- {label}: not included (file not found)\n"));
            continue;
        }
        if resolved.is_dir() {
            out.push_str(&format!(
                "\n- {label} (directory; use builtin:list_dir to explore)\n"
            ));
            continue;
        }
        let bytes = match std::fs::read(&resolved) {
            Ok(b) => b,
            Err(e) => {
                let error = e.to_string().replace(['\r', '\n'], " ");
                out.push_str(&format!("\n- {label}: cannot read ({error})\n"));
                continue;
            }
        };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            out.push_str(&format!(
                "\n- {label}: binary ({} bytes), not included\n",
                bytes.len()
            ));
            continue;
        }
        if remaining == 0 {
            out.push_str(&format!(
                "\n- {label} ({} bytes; attachment budget exhausted, read on demand)\n",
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
        // A partial excerpt is also evidence of a particular disk version.
        if cap > 0 {
            if !truncated && matches!(text, std::borrow::Cow::Borrowed(_)) {
                versions.record_full_attachment(&resolved, &bytes);
            } else {
                versions.record(&resolved, &bytes);
            }
        }
        remaining -= body_chars;
        let lang = resolved.extension().and_then(|ext| ext.to_str())
            .filter(|ext| ext.chars().all(|ch| ch.is_ascii_alphanumeric()))
            .unwrap_or("");
        let fence = "`".repeat(3.max(body.split(|ch| ch != '`').map(str::len).max().unwrap_or(0) + 1));
        out.push_str(&format!("\n{fence}{lang}\n{body}\n{fence}\n"));
        if truncated {
            out.push_str(&format!(
                "[... truncated at {} of {} chars; use builtin:read_file with offset for the rest ...]\n",
                body_chars,
                text_chars
            ));
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_protect_truncated_but_not_omitted_attachments() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        let versions = laji_core::ports::checkpoint::AttachmentVersions::default();
        std::fs::write(ws.join("full"), "完整").unwrap();
        std::fs::write(ws.join("partial"), "截断的文件").unwrap();
        std::fs::write(ws.join("omitted"), "file").unwrap();
        render_with_versions(
            &ws,
            &["full".into(), "partial".into(), "omitted".into()],
            3,
            5,
            &versions,
        );
        assert!(versions.tracks(&ws.join("full")));
        assert!(!versions.matches(&ws.join("full"), Some(b"changed")));
        assert!(versions.tracks(&ws.join("partial")));
        assert!(!versions.matches(&ws.join("partial"), Some(b"changed")));
        assert!(!versions.tracks(&ws.join("omitted")));
        std::fs::write(ws.join("full"), "new").unwrap();
        render_with_versions(&ws, &["full".into()], 3, 5, &versions);
        assert!(!versions.matches(&ws.join("full"), Some(b"new")));
        versions.refresh(&ws.join("full"), Some(b"new"));
        assert!(versions.matches(&ws.join("full"), Some(b"new")));
    }

    #[test]
    fn only_full_attachments_in_the_initial_render_refresh_inherited_versions() {
        use laji_core::ports::checkpoint::AttachmentVersions;
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().canonicalize().unwrap();
        let path = ws.join("f.txt");
        let parent = AttachmentVersions::default();
        parent.record(&path, b"old");
        let changes = parent.take_changes(&ws);
        std::fs::write(&path, b"updated").unwrap();
        for cap in [2, 20] {
            let child = AttachmentVersions::default();
            child.inherit(&ws, changes.clone());
            render_with_versions(&ws, &["f.txt".into()], cap, 100, &child);
            assert_eq!(child.matches(&path, Some(b"updated")), cap == 20);
            assert_eq!(child.take_changes(&ws).len(), 1);
            assert!(child.take_changes(&ws).is_empty());
            std::fs::write(&path, b"another").unwrap();
            render_with_versions(&ws, &["f.txt".into()], 20, 100, &child);
            assert!(!child.matches(&path, Some(b"another")));
            std::fs::write(&path, b"updated").unwrap();
        }
    }

    #[test]
    fn rereading_different_versions_cannot_fill_gaps() {
        let versions = laji_core::ports::checkpoint::AttachmentVersions::default();
        let path = Path::new("example");
        versions.record(path, b"original");
        versions.observe_page(path, b"a\nb", 1, 1, 2);
        versions.observe_page(path, b"x\nb", 2, 2, 2);
        assert!(!versions.matches(path, Some(b"x\nb")));
        versions.observe_page(path, b"x\nb", 1, 1, 2);
        assert!(versions.matches(path, Some(b"x\nb")));
        versions.observe_page(path, b"", 1, 0, 0);
        assert!(versions.matches(path, Some(b"")));
    }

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
        assert!(s.contains("missing.rs\": not included"));
    }
}
