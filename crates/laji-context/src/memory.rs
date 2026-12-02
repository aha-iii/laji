//! L0 记忆注入：项目记忆（`<workspace>/.laji/memory.md`）在前，全局记忆（`data_dir()/memory.md`）在后。
//!
//! 位置固定在规则之后、repo map 之前：记忆是用户 / 模型显式记下的事实，优先级低于规则文件，
//! 高于由索引派生的骨架。文件格式与写入见 `laji_core::memory`。

use std::path::Path;

use laji_core::memory::{project_memory_path, read_memory};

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
    if full.len() <= max_chars {
        return Some(full);
    }
    let marker = "\n… (memory truncated: context budget; `laji memory show` prints the full file)";
    let mut cut = max_chars.saturating_sub(marker.len()).max(header.len());
    while cut > 0 && !full.is_char_boundary(cut) {
        cut -= 1;
    }
    Some(format!("{}{marker}", &full[..cut]))
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
