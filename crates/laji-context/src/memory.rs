//! L0 记忆注入：项目记忆（`<workspace>/.laji/memory.md`）在前，全局记忆（`data_dir()/memory.md`）在后。
//!
//! 位置固定在规则之后、repo map 之前：记忆是用户 / 模型显式记下的事实，优先级低于规则文件，
//! 高于由索引派生的骨架。文件格式与写入见 `laji_core::memory`。

use std::path::Path;

use laji_core::memory::{project_memory_path, read_memory};

/// The user-edited global file is a source of its own. Project Markdown is an
/// export of the database and cannot be used to fill a missing authoritative recall.
pub const GLOBAL_MEMORY_HEADER: &str = "# Global memory notes";

pub fn global_memory_section(path: &Path, max_chars: usize) -> Option<String> {
    let text = read_memory(path).ok().flatten()?;
    let mut remaining = max_chars.checked_sub(GLOBAL_MEMORY_HEADER.chars().count() + 2)?;
    let mut lines = Vec::new();
    for line in text.trim_end().lines() {
        let needed = line.chars().count() + 2 + usize::from(!lines.is_empty());
        if needed > remaining {
            break;
        }
        lines.push(format!("> {line}"));
        remaining -= needed;
    }
    (!lines.is_empty()).then(|| format!("{GLOBAL_MEMORY_HEADER}\n\n{}", lines.join("\n")))
}

/// 渲染记忆段；`global` 为全局记忆文件路径（`None` = 不读全局）。两个文件都不存在返回 `None`。
/// 合计超过 `max_chars` 时截断并标注。读文件失败不让 Run 失败：以一行说明代替该段内容。
pub fn memory_section(workspace: &Path, global: Option<&Path>, max_chars: usize) -> Option<String> {
    if max_chars == 0 {
        return None;
    }
    let project = project_memory_path(workspace);
    let mut sources: Vec<(&str, &Path)> = vec![("Project memory", project.as_path())];
    if let Some(g) = global {
        sources.push(("Global memory", g));
    }
    let mut parts: Vec<String> = Vec::new();
    for (title, path) in sources {
        match read_memory(path) {
            Ok(Some(text)) => parts.push(format!("## {title}\n{}", text.trim_end())),
            Ok(None) => {}
            Err(e) => parts.push(format!("## {title}\n(unreadable: {e})")),
        }
    }
    if parts.is_empty() {
        return None;
    }
    let header = "# Memory (facts recorded by earlier runs and the user; verify if in doubt)\n\n";
    let full = format!("{header}{}", parts.join("\n\n"));
    if full.chars().count() <= max_chars {
        return Some(full);
    }
    let marker = "\n… (memory truncated: context budget; `laji memory show` prints the full file)";
    let keep_chars = max_chars
        .saturating_sub(marker.chars().count())
        .max(header.chars().count());
    let cut = full
        .char_indices()
        .nth(keep_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(full.len());
    Some(format!("{}{marker}", &full[..cut]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_file_is_independent_of_the_project_export() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("memory.md");
        std::fs::write(&file, "remember this\n# Literal content heading\n").unwrap();
        let section = global_memory_section(&file, 100).unwrap();
        assert_eq!(crate::context_sections(&section).len(), 1);
        assert!(section.contains("> # Literal content heading"));
        let cap = GLOBAL_MEMORY_HEADER.chars().count() + 2 + "> remember this".chars().count();
        assert_eq!(global_memory_section(&file, cap).unwrap(),
            format!("{GLOBAL_MEMORY_HEADER}\n\n> remember this"));
    }

    #[test]
    fn project_then_global_and_truncation() {
        let tmp = tempfile::tempdir().unwrap();
        let global = tmp.path().join("global.md");
        assert!(memory_section(tmp.path(), Some(&global), 4000).is_none());
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        std::fs::write(
            tmp.path().join(".laji/memory.md"),
            "- [2026-09-03] cargo runs in WSL\n",
        )
        .unwrap();
        let s = memory_section(tmp.path(), Some(&global), 4000).unwrap();
        assert!(s.starts_with("# Memory"));
        assert!(s.contains("## Project memory\n- [2026-09-03] cargo runs in WSL"));
        assert!(!s.contains("Global memory"));

        std::fs::write(&global, "- prefer short commit messages\n").unwrap();
        let s = memory_section(tmp.path(), Some(&global), 4000).unwrap();
        assert!(s.find("Project memory").unwrap() < s.find("Global memory").unwrap());
        assert!(memory_section(tmp.path(), None, 4000)
            .unwrap()
            .contains("Global memory")
            .eq(&false));

        let tight = memory_section(tmp.path(), Some(&global), 130).unwrap();
        assert!(tight.contains("truncated"));
        assert!(memory_section(tmp.path(), Some(&global), 0).is_none());
    }

    #[test]
    fn cjk_budget_counts_chars_not_utf8_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        // 100 个汉字 = 300 字节；预算 250 字符应完整保留而非按字节误截断。
        let line = format!("- [2026-12-09] {}\n", "汉".repeat(100));
        std::fs::write(tmp.path().join(".laji/memory.md"), &line).unwrap();
        let s = memory_section(tmp.path(), None, 250).unwrap();
        assert!(!s.contains("truncated"), "should fit in char budget: {s}");
        assert!(s.contains(&"汉".repeat(100)));
    }
}
