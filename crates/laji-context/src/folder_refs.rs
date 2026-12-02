//! `@Folder` fallback：索引未就绪时列出目录一级条目。

use std::path::Path;

use laji_core::resolve_in_workspace;

/// 无 index 时的目录骨架；`cap` 为字符上限（0 = 空串）。
pub fn render_fallback(workspace: &Path, folder: &str, cap: usize) -> String {
    if cap == 0 {
        return String::new();
    }
    let resolved = match resolve_in_workspace(workspace, folder) {
        Ok(r) => r,
        Err(e) => return format!("# Folder: `{folder}`\n(not included: {e})\n"),
    };
    if !resolved.is_dir() {
        return format!("# Folder: `{folder}`\n(not a directory)\n");
    }
    let mut out = format!("# Folder: `{folder}/`\n");
    let entries = match std::fs::read_dir(&resolved) {
        Ok(e) => e,
        Err(e) => {
            out.push_str(&format!("(cannot list: {e})\n"));
            return truncate_to_cap(out, cap);
        }
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect();
    names.sort();
    for name in names {
        let line = format!("- {name}\n");
        if out.len() + line.len() > cap {
            out.push_str("… (folder listing truncated; use builtin:list_dir)\n");
            break;
        }
        out.push_str(&line);
    }
    truncate_to_cap(out, cap)
}

fn truncate_to_cap(mut s: String, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s;
    }
    s = s.chars().take(cap).collect();
    s.push_str("\n… (truncated)\n");
    s
}
