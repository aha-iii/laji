//! L2：编辑器中打开文件的骨架注入。
//!
//! 打开的文件大概率与任务相关，但全文注入太贵；这里只注入「文件头部 + 看起来像定义 /
//! 签名的行」（带行号），让模型知道文件里有什么、该从哪一行 `read_file`。
//! 判定用简单的行首关键字启发式，跨语言、无需 grammar；精确符号在 index crate。

use std::path::Path;

use laji_core::resolve_in_workspace;

/// 每个文件无条件注入的头部行数（import / package / 模块注释）。
const HEADER_LINES: usize = 12;
/// 每个文件最多注入的签名行数。
const MAX_SIGNATURE_LINES: usize = 40;
/// 单行最长字符数；更长的签名截断。
const LINE_MAX_CHARS: usize = 140;
/// 单文件最少分得的预算；低于此值只列路径（避免注入无意义的半行）。
const MIN_PER_FILE_CHARS: usize = 200;

/// 行首（去缩进后）以这些关键字开头视为定义 / 签名行。
const SIGNATURE_PREFIXES: &[&str] = &[
    "pub fn",
    "pub async fn",
    "fn ",
    "async fn",
    "pub struct",
    "struct ",
    "pub enum",
    "enum ",
    "pub trait",
    "trait ",
    "impl ",
    "impl<",
    "pub mod",
    "mod ",
    "pub type",
    "type ",
    "pub const",
    "const ",
    "pub static",
    "macro_rules!",
    "def ",
    "async def",
    "class ",
    "func ",
    "function ",
    "async function",
    "export ",
    "interface ",
    "abstract class",
    "public ",
    "private ",
    "protected ",
    "static ",
    "@",
    "package ",
    "namespace ",
];

/// 渲染打开文件段。`budget_chars` 为 0 时只列路径。
pub fn render(workspace: &Path, open_files: &[String], budget_chars: usize) -> String {
    let mut out = String::from("# Files open in the editor\n");
    if open_files.is_empty() {
        return String::new();
    }
    if budget_chars == 0 {
        out.push_str("(read with builtin:read_file if relevant)\n");
        for f in open_files {
            out.push_str(&format!("- `{f}`\n"));
        }
        return out.trim_end().to_string();
    }
    let per_file = (budget_chars / open_files.len()).max(1);
    let mut remaining = budget_chars;
    for f in open_files {
        let Ok(resolved) = resolve_in_workspace(workspace, f) else {
            out.push_str(&format!("- `{f}` (outside workspace; not read)\n"));
            continue;
        };
        if !resolved.is_file() {
            out.push_str(&format!("- `{f}` (not a readable file)\n"));
            continue;
        }
        let cap = per_file.min(remaining);
        if cap < MIN_PER_FILE_CHARS {
            out.push_str(&format!("- `{f}` (budget exhausted; read on demand)\n"));
            continue;
        }
        let Ok(bytes) = std::fs::read(&resolved) else {
            out.push_str(&format!("- `{f}` (cannot read)\n"));
            continue;
        };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            out.push_str(&format!("- `{f}` (binary)\n"));
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let skeleton = skeleton(&text, cap);
        remaining = remaining.saturating_sub(skeleton.chars().count());
        out.push_str(&format!(
            "## `{f}` ({} lines; skeleton — `LINE|text`)\n{skeleton}\n",
            text.lines().count()
        ));
    }
    out.trim_end().to_string()
}

/// 头部 + 签名行，带行号；总长不超过 `cap`。
pub fn skeleton(text: &str, cap: usize) -> String {
    let mut out = String::new();
    let mut out_chars = 0usize;
    let mut sig_count = 0usize;
    let mut last_emitted = 0usize;
    for (i, raw) in text.lines().enumerate() {
        let n = i + 1;
        let is_header = n <= HEADER_LINES;
        let trimmed = raw.trim_start();
        let is_sig =
            !trimmed.is_empty() && SIGNATURE_PREFIXES.iter().any(|p| trimmed.starts_with(p));
        let keep = is_header || (is_sig && sig_count < MAX_SIGNATURE_LINES);
        if !keep {
            continue;
        }
        if is_sig && !is_header {
            sig_count += 1;
        }
        let shown: String = raw.chars().take(LINE_MAX_CHARS).collect();
        let line = if n > last_emitted + 1 && last_emitted > 0 {
            format!("…\n{n}|{shown}\n")
        } else {
            format!("{n}|{shown}\n")
        };
        let line_chars = line.chars().count();
        if out_chars + line_chars > cap {
            out.push_str("… (truncated: open-files budget)\n");
            break;
        }
        out.push_str(&line);
        out_chars += line_chars;
        last_emitted = n;
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skeleton_keeps_header_and_signatures_with_gaps() {
        let mut src = String::new();
        for i in 1..=20 {
            src.push_str(&format!("// header {i}\n"));
        }
        src.push_str("let x = 1;\n\npub fn alpha() {}\n    body\n\nstruct Beta;\n");
        let s = skeleton(&src, 10_000);
        assert!(s.contains("1|// header 1"));
        assert!(s.contains("12|// header 12"));
        assert!(
            !s.contains("13|// header 13"),
            "beyond HEADER_LINES only signatures"
        );
        assert!(s.contains("23|pub fn alpha() {}"));
        assert!(s.contains("26|struct Beta;"));
        assert!(!s.contains("body"));
        assert!(s.contains("…\n23|"), "gap marker before a jump: {s}");
    }

    #[test]
    fn render_respects_budget_and_lists_paths_when_zero() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        std::fs::write(ws.join("a.rs"), "pub fn a() {}\n".repeat(50)).unwrap();
        let listed = render(&ws, &["a.rs".into(), "missing.rs".into()], 0);
        assert!(listed.contains("- `a.rs`"));
        assert!(!listed.contains("1|pub fn"));

        let full = render(&ws, &["a.rs".into()], 5_000);
        assert!(full.contains("1|pub fn a() {}"));
        assert!(full.contains("(50 lines;"));

        let tiny = render(&ws, &["a.rs".into()], 300);
        assert!(tiny.contains("truncated: open-files budget"), "{tiny}");
        assert!(tiny.len() < 700);
    }
}
