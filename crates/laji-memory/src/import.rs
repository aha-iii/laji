//! Legacy `.nerve/memory.md` 导入。

use std::path::Path;

use laji_core::memory::read_memory;

/// 解析 `- [YYYY-MM-DD] note` 行，返回 note 正文。
pub fn parse_markdown_line(line: &str) -> Option<String> {
    let line = line.trim();
    if !line.starts_with("- [") {
        return None;
    }
    let rest = line.strip_prefix("- [")?;
    let end = rest.find(']')?;
    let note = rest[end + 1..].trim();
    if note.is_empty() {
        None
    } else {
        Some(note.to_string())
    }
}

/// 读取 markdown 文件并返回 note 列表。
///
/// 导入属于**机制写入**（`sync_workspace` 每轮把文件里的新行同步进数据库），不是用户的
/// 显式指令，所以要过两道过滤：
/// 1. 运行噪声（`(stopped: wall clock budget …)` 这类收尾桩）；
/// 2. **会话尾巴形状**（`Session "标题": 末条助手原文`）——它属于情景层，而导入会给每一行
///    贴 `UserConfirmed`(1.0)，于是它绕开 `is_semantic_injectable` 对 `SessionDigest` 的
///    排除，直接锅进 pinned 区（本机实测 22 条噪声全是这种形状）。情景层那份由 Run 终态
///    正常写入，导入不需要也不该复制它。判定复用 `cleanup::digest_title`：**形状比 source
///    可靠**，因为洗白正是把 source 改掉。
pub fn import_legacy_markdown(path: &Path) -> laji_core::AgentResult<Vec<String>> {
    let Some(text) = read_memory(path)? else {
        return Ok(Vec::new());
    };
    Ok(text
        .lines()
        .filter_map(parse_markdown_line)
        .filter(|note| !laji_core::memory::is_runtime_noise(note))
        .filter(|note| crate::cleanup::digest_title(note).is_none())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bullet_lines() {
        assert_eq!(
            parse_markdown_line("- [2026-01-01] cargo in WSL").as_deref(),
            Some("cargo in WSL")
        );
        assert!(parse_markdown_line("# heading").is_none());
    }

    #[test]
    fn import_skips_runtime_noise_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("memory.md");
        std::fs::write(
            &path,
            "- [2026-10-01] 项目用 WSL 跑 cargo\n\
             - [2026-10-02] (stopped: wall clock budget of 1000s reached)\n\
             - [2026-10-03] (stopped: model returned an empty response 3 times)\n",
        )
        .unwrap();
        let notes = import_legacy_markdown(&path).unwrap();
        assert_eq!(notes, vec!["项目用 WSL 跑 cargo".to_string()]);
    }

    #[test]
    fn import_skips_session_digest_shaped_lines() {
        // 摘要形状的行不能经导入变成 `UserConfirmed`(1.0)：那会绕开会话摘要的排除判据，
        // 每轮占 pinned 配额（本机实测 22 条噪声全来自这条路）。
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("memory.md");
        std::fs::write(
            &path,
            "- [2026-10-01] 项目用 WSL 跑 cargo\n\
             - [2026-10-02] Session \"1+1=？\": 1+1 = 2\n\
             - [2026-10-03] Session \"看看 context engine 怎么实现的\": 2\n",
        )
        .unwrap();
        let notes = import_legacy_markdown(&path).unwrap();
        assert_eq!(notes, vec!["项目用 WSL 跑 cargo".to_string()]);
    }
}
