//! Evidence::Cite → `CoverageSet`（与 Page 同键空间）。

use std::path::Path;

use laji_context::{ContextHints, Selection};
use laji_core::resolve_in_workspace;

use crate::session_tool_cache::SessionToolCache;

/// Run 首轮：把会注入的选区 / `@` 附件行范围记入 Coverage（不计页数）。
pub fn seed_from_hints(
    cache: &SessionToolCache,
    workspace: &Path,
    workspace_key: &str,
    session_root: &str,
    hints: &ContextHints,
    attachment_file_chars: usize,
    selection_chars: usize,
) {
    seed_selections(
        cache,
        workspace,
        workspace_key,
        session_root,
        &hints.selections,
        selection_chars,
    );
    seed_explicit_attachments(
        cache,
        workspace,
        workspace_key,
        session_root,
        &hints.explicit_paths,
        attachment_file_chars,
    );
}

fn seed_selections(
    cache: &SessionToolCache,
    workspace: &Path,
    workspace_key: &str,
    session_root: &str,
    selections: &[Selection],
    budget_chars: usize,
) {
    let mut remaining = budget_chars;
    for s in selections {
        if !s.range_valid() {
            continue;
        }
        let text_len = if s.text.is_empty() {
            match read_selection_lines(workspace, s) {
                Ok(t) => t.len(),
                Err(_) => continue,
            }
        } else {
            s.text.len()
        };
        if budget_chars > 0 && (remaining == 0 || text_len > remaining) {
            continue;
        }
        if budget_chars > 0 {
            remaining = remaining.saturating_sub(text_len);
        }
        cache.record_cite_coverage(
            workspace_key,
            session_root,
            &s.path,
            s.start_line,
            s.end_line,
        );
    }
}

fn seed_explicit_attachments(
    cache: &SessionToolCache,
    workspace: &Path,
    workspace_key: &str,
    session_root: &str,
    paths: &[String],
    file_cap: usize,
) {
    for p in paths {
        let Ok(resolved) = resolve_in_workspace(workspace, p) else {
            continue;
        };
        if !resolved.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&resolved) else {
            continue;
        };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let cap = file_cap.max(1);
        let body = if text.len() > cap {
            &text[..floor_char_boundary(&text, cap)]
        } else {
            &text[..]
        };
        let end = body.lines().count().max(1) as u32;
        cache.record_cite_coverage(workspace_key, session_root, p, 1, end);
    }
}

fn read_selection_lines(workspace: &Path, s: &Selection) -> Result<String, String> {
    let resolved = resolve_in_workspace(workspace, &s.path).map_err(|e| e.to_string())?;
    if !resolved.is_file() {
        return Err("not a file".into());
    }
    let bytes = std::fs::read(&resolved).map_err(|e| e.to_string())?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err("binary".into());
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return Ok(String::new());
    }
    let start = (s.start_line as usize).saturating_sub(1);
    let end = (s.end_line as usize).min(lines.len());
    if start >= end {
        return Err("range".into());
    }
    Ok(lines[start..end].join("\n"))
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}
