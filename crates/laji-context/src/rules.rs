//! L0 规则：仅 `{workspace}/.laji/rules/*.{md,mdc}`。
//!
//! 不读取 AGENTS.md、`.cursor/rules`、`config_dir/rules/` 等 Cursor/Claude 约定路径。

use std::path::{Path, PathBuf};

use laji_core::ContextInjectionMode;

/// 保留供调用方传入 injection 模式；当前发现路径与 Lazy/Full 无关。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RulesLoadOptions<'a> {
    pub mode: ContextInjectionMode,
    pub seed_paths: &'a [String],
}

impl RulesLoadOptions<'_> {
    pub fn full() -> RulesLoadOptions<'static> {
        RulesLoadOptions {
            mode: ContextInjectionMode::Full,
            seed_paths: &[],
        }
    }
}

/// 一段已加载的规则文本及其来源，供渲染与调试。
#[derive(Debug, Clone)]
pub struct RuleChunk {
    pub source: PathBuf,
    pub content: String,
}

/// 发现工作区 `.laji/rules/`（与 [`load_rules`] 同源）。
pub fn discover_user_rules(workspace: &Path) -> Vec<RuleChunk> {
    discover_laji_workspace_rules(workspace)
}

fn discover_laji_workspace_rules(workspace: &Path) -> Vec<RuleChunk> {
    laji_rules_dir(laji_core::workspace_user_rules_dir(workspace))
}

fn laji_rules_dir(dir: PathBuf) -> Vec<RuleChunk> {
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .map(|e| e == "mdc" || e == "md")
                    .unwrap_or(false)
        })
        .collect();
    files.sort();
    files.into_iter().filter_map(read_rule_file_chunk).collect()
}

/// 收集所有生效 Laji 规则；不做截断。
pub fn discover_rules(workspace: &Path) -> Vec<RuleChunk> {
    discover_rules_with_options(workspace, RulesLoadOptions::full())
}

pub fn discover_rules_with_options(
    workspace: &Path,
    _opts: RulesLoadOptions<'_>,
) -> Vec<RuleChunk> {
    discover_laji_workspace_rules(workspace)
}

fn read_rule_file_chunk(path: PathBuf) -> Option<RuleChunk> {
    let raw = std::fs::read_to_string(&path).ok()?;
    let (_, body) = split_front_matter(&raw);
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    Some(RuleChunk {
        source: path,
        content: body.to_string(),
    })
}

/// 合并 User Rules 并按预算截断；无内容返回 None。
pub fn load_user_rules(workspace: &Path, max_chars: usize) -> Option<String> {
    let chunks = discover_user_rules(workspace);
    merge_rule_chunks(chunks, max_chars)
}

/// 合并并按预算截断；无规则返回 None。
pub fn load_rules(workspace: &Path, max_chars: usize) -> Option<String> {
    load_rules_with_options(workspace, max_chars, RulesLoadOptions::full())
}

/// 按注入策略加载规则（发现路径仅 `.laji/rules/`）。
pub fn load_rules_with_options(
    workspace: &Path,
    max_chars: usize,
    opts: RulesLoadOptions<'_>,
) -> Option<String> {
    let chunks = discover_rules_with_options(workspace, opts);
    merge_rule_chunks(chunks, max_chars)
}

fn merge_rule_chunks(chunks: Vec<RuleChunk>, max_chars: usize) -> Option<String> {
    if chunks.is_empty() {
        return None;
    }
    let mut out = String::new();
    let mut remaining = max_chars;
    for c in chunks {
        let header = format!("<!-- source: {} -->\n", c.source.display());
        let header_chars = header.chars().count();
        if remaining <= header_chars + 64 {
            out.push_str("\n<!-- further rule files omitted: context budget exhausted -->");
            break;
        }
        remaining -= header_chars;
        out.push_str(&header);
        let content_chars = c.content.chars().count();
        if content_chars <= remaining {
            remaining -= content_chars;
            out.push_str(&c.content);
        } else {
            let cut = byte_index_of_char(&c.content, remaining);
            out.push_str(&c.content[..cut]);
            out.push_str("\n<!-- truncated: context budget exhausted -->");
            remaining = 0;
        }
        out.push_str("\n\n");
    }
    Some(out.trim_end().to_string())
}

fn byte_index_of_char(s: &str, max_chars: usize) -> usize {
    s.char_indices()
        .nth(max_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(s.len())
}

/// 拆出 `---\n...\n---` front matter；无 front matter 时 front 为空串。
fn split_front_matter(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        return ("", trimmed);
    };
    let rest = rest
        .strip_prefix('\n')
        .or_else(|| rest.strip_prefix("\r\n"));
    let Some(rest) = rest else {
        return ("", trimmed);
    };
    let Some(end) = rest.find("\n---") else {
        return ("", trimmed);
    };
    let front = &rest[..end];
    let body = &rest[end + 4..];
    (front, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_laji_rules_sorted() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".laji/rules");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("b.md"), "rule b").unwrap();
        std::fs::write(dir.join("a.mdc"), "---\ndescription: x\n---\nrule a").unwrap();

        let s = load_rules(tmp.path(), 10_000).unwrap();
        let a_pos = s.find("rule a").unwrap();
        let b_pos = s.find("rule b").unwrap();
        assert!(a_pos < b_pos);
    }

    #[test]
    fn ignores_cursor_and_agents_paths() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("AGENTS.md"), "agents").unwrap();
        let cursor = tmp.path().join(".cursor/rules");
        std::fs::create_dir_all(&cursor).unwrap();
        std::fs::write(cursor.join("x.mdc"), "---\nalwaysApply: true\n---\nCURSOR").unwrap();

        assert!(load_rules(tmp.path(), 10_000).is_none());
    }

    #[test]
    fn user_rules_same_as_laji_rules_dir() {
        let ws = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(ws.path().join(".laji/rules")).unwrap();
        std::fs::write(ws.path().join(".laji/rules/ws.md"), "laji rule").unwrap();

        let s = load_user_rules(ws.path(), 10_000).unwrap();
        assert!(s.contains("laji rule"));
    }

    #[test]
    fn truncates_to_budget() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/big.md"), "x".repeat(5000)).unwrap();
        let s = load_rules(tmp.path(), 1000).unwrap();
        assert!(s.len() < 1200);
        assert!(s.contains("truncated"));
    }
}
