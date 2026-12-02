//! `@symbol` / `@Code`（行范围）渲染：L2 显式上下文，由 runtime 解析后注入。

use crate::text::truncate_chars;
use std::path::Path;

use laji_core::resolve_in_workspace;

/// 从磁盘读取 `[start_line, end_line]`（1-based 含端）并格式化为 markdown 块。
pub fn render_code_range(
    workspace: &Path,
    path: &str,
    start_line: u32,
    end_line: u32,
    cap: usize,
) -> String {
    if cap == 0 {
        return String::new();
    }
    if start_line == 0 || end_line == 0 || end_line < start_line {
        return format!("# @Code `{path}`\n(invalid line range {start_line}-{end_line})\n");
    }
    let resolved = match resolve_in_workspace(workspace, path) {
        Ok(r) => r,
        Err(e) => return format!("# @Code `{path}`\n(not included: {e})\n"),
    };
    if !resolved.is_file() {
        return format!("# @Code `{path}`\n(not a file)\n");
    }
    let text = match std::fs::read_to_string(&resolved) {
        Ok(t) => t,
        Err(e) => return format!("# @Code `{path}`\n(cannot read: {e})\n"),
    };
    let start = start_line.saturating_sub(1) as usize;
    let end = end_line as usize;
    let lines: Vec<&str> = text.lines().collect();
    if start >= lines.len() {
        return format!("# @Code `{path}:{start_line}-{end_line}`\n(start line beyond file end)\n");
    }
    let end = end.min(lines.len());
    let slice = lines[start..end].join("\n");
    let lang = resolved.extension().and_then(|e| e.to_str()).unwrap_or("");
    let header = format!("# @Code `{path}:{start_line}-{end_line}`\n");
    let body = format!("```{lang}\n{slice}\n```\n");
    truncate_block(header, body, cap)
}

/// 将 indexer / runtime 组装的符号块截断到字符上限。
pub fn truncate_block(header: String, body: String, cap: usize) -> String {
    if cap == 0 {
        return String::new();
    }
    if header.len() + body.len() <= cap {
        return format!("{header}{body}");
    }
    let room = cap.saturating_sub(header.len());
    if room < 32 {
        return truncate_chars(&header, cap, "… (truncated)\n");
    }
    format!(
        "{}{}",
        header,
        truncate_chars(&body, room, "… (truncated)\n")
    )
}

// 裁剪实现已收敛到 `crate::text`（唯一实现，字符口径 + 边界安全）。
// 曾在此处的私有副本因「判定用字节、切取用字符」出现过预算静默失效，勿再就地重写。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_line_range() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.rs"), "line1\nline2\nline3\n").unwrap();
        let s = render_code_range(dir.path(), "a.rs", 2, 3, 500);
        assert!(s.contains("line2"));
        assert!(s.contains("line3"));
        assert!(!s.contains("line1"));
    }
}
