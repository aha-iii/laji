//! 写类工具的审批预览：unified diff。
//!
//! 只在审批前调用，纯函数、不落盘。输出面向人（终端 / IDE 面板），
//! 因此有行数与字节上限——一个 2000 行的重写没人会逐行看，超出部分以摘要代替。

use similar::TextDiff;

/// 预览最多保留的行数；超过时保留前 N 行并追加统计。
pub const MAX_PREVIEW_LINES: usize = 200;
/// 预览字节上限（防止巨型单行）。
pub const MAX_PREVIEW_BYTES: usize = 32 * 1024;

/// 生成 `--- a/<path>` / `+++ b/<path>` 头的 unified diff（3 行上下文）。
/// `old` 为 `None` 表示新建文件。
pub fn unified(path: &str, old: Option<&str>, new: &str) -> String {
    unified_full(path, path, old, Some(new))
}

/// 通用版本：`old = None` 为新建（`--- /dev/null`），`new = None` 为删除（`+++ /dev/null`），
/// `old_path != new_path` 为重命名（头部路径不同）。两者都为 `None` 无意义，返回空串。
pub fn unified_full(
    old_path: &str,
    new_path: &str,
    old: Option<&str>,
    new: Option<&str>,
) -> String {
    if old.is_none() && new.is_none() {
        return String::new();
    }
    let old_text = old.unwrap_or("");
    let new_text = new.unwrap_or("");
    let diff = TextDiff::from_lines(old_text, new_text);
    let header_old = if old.is_some() {
        format!("a/{old_path}")
    } else {
        "/dev/null".to_string()
    };
    let header_new = if new.is_some() {
        format!("b/{new_path}")
    } else {
        "/dev/null".to_string()
    };
    let body = diff
        .unified_diff()
        .context_radius(3)
        .header(&header_old, &header_new)
        .to_string();
    cap(body, &diff)
}

/// 新增 / 删除行数（用于变更摘要，不截断）。
pub fn line_counts(old: &str, new: &str) -> (u32, u32) {
    let diff = TextDiff::from_lines(old, new);
    let (ins, del) = counts(&diff);
    (ins as u32, del as u32)
}

fn cap(body: String, diff: &TextDiff<'_, '_, '_, str>) -> String {
    let mut lines = body.lines();
    let mut out = String::new();
    for (n, line) in lines.by_ref().enumerate() {
        if n >= MAX_PREVIEW_LINES || out.len() + line.len() + 1 > MAX_PREVIEW_BYTES {
            let (ins, del) = counts(diff);
            let remaining = lines.count() + 1;
            out.push_str(&format!(
                "... {remaining} more diff lines omitted (total +{ins} -{del}) ...\n"
            ));
            return out;
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn counts(diff: &TextDiff<'_, '_, '_, str>) -> (usize, usize) {
    let mut ins = 0;
    let mut del = 0;
    for op in diff.ops() {
        for change in diff.iter_changes(op) {
            match change.tag() {
                similar::ChangeTag::Insert => ins += 1,
                similar::ChangeTag::Delete => del += 1,
                similar::ChangeTag::Equal => {}
            }
        }
    }
    (ins, del)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edit_produces_headers_and_hunks() {
        let d = unified(
            "src/a.rs",
            Some("fn a() {}\nfn b() {}\n"),
            "fn a() {}\nfn c() {}\n",
        );
        assert!(d.starts_with("--- a/src/a.rs\n+++ b/src/a.rs\n"));
        assert!(d.contains("-fn b() {}"));
        assert!(d.contains("+fn c() {}"));
    }

    #[test]
    fn new_file_uses_dev_null() {
        let d = unified("new.txt", None, "hello\n");
        assert!(d.starts_with("--- /dev/null\n+++ b/new.txt\n"));
        assert!(d.contains("+hello"));
    }

    #[test]
    fn delete_and_rename_headers() {
        let d = unified_full("gone.txt", "gone.txt", Some("bye\n"), None);
        assert!(d.starts_with("--- a/gone.txt\n+++ /dev/null\n"), "{d}");
        assert!(d.contains("-bye"));

        let d = unified_full("a.txt", "b.txt", Some("one\n"), Some("two\n"));
        assert!(d.starts_with("--- a/a.txt\n+++ b/b.txt\n"), "{d}");
        // 内容完全相同时 similar 不输出任何 hunk（也没有头）；调用方须自行处理纯 rename。
        assert!(unified_full("a.txt", "b.txt", Some("same\n"), Some("same\n")).is_empty());
    }

    #[test]
    fn long_diffs_are_capped_with_summary() {
        let new: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        let d = unified("big.txt", None, &new);
        assert!(d.lines().count() <= MAX_PREVIEW_LINES + 1);
        assert!(d.contains("more diff lines omitted (total +1000 -0)"));
    }

    #[test]
    fn line_counts_are_exact() {
        assert_eq!(line_counts("a\nb\n", "a\nc\nd\n"), (2, 1));
    }
}
