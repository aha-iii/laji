//! 显式上下文引用（`@Folder` / `@symbol` / `@Code`），与 `explicit_paths` 文件附件区分。

use std::path::Path;

use laji_core::resolve_in_workspace;

use crate::ContextHints;

/// 用户 `@` 引用的结构化上下文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextRef {
    /// `@path/to/dir/`：注入目录骨架（index `folder_map` 或 fallback 列表）。
    Folder { path: String },
    /// `@symbol:name`：按需查找候选声明。
    Symbol { name: String },
    /// `@path:10-25` / `@path#L10-L25`：指定行范围源码。
    CodeRange {
        path: String,
        start_line: u32,
        end_line: u32,
    },
    /// Composer 勾选的本条 Run 可用技能（非 user_prompt 文本）。
    Skill { name: String },
}

/// 客户端经 `explicit_paths` 传递的结构化引用前缀（非磁盘路径）。
pub const WIRE_SYMBOL_PREFIX: &str = "sym:";
pub const WIRE_RANGE_PREFIX: &str = "range:";
pub const WIRE_SKILL_PREFIX: &str = "skill:";

impl ContextRef {
    pub fn folder(path: impl Into<String>) -> Self {
        Self::Folder { path: path.into() }
    }

    pub fn symbol(name: impl Into<String>) -> Self {
        Self::Symbol { name: name.into() }
    }

    pub fn code_range(path: impl Into<String>, start_line: u32, end_line: u32) -> Self {
        Self::CodeRange {
            path: path.into(),
            start_line,
            end_line,
        }
    }

    pub fn path(&self) -> &str {
        match self {
            Self::Folder { path } | Self::CodeRange { path, .. } => path.as_str(),
            Self::Symbol { name } | Self::Skill { name } => name.as_str(),
        }
    }

    pub fn is_folder(&self) -> bool {
        matches!(self, Self::Folder { .. })
    }
}

impl ContextHints {
    /// `context_refs` 中所有目录路径。
    pub fn folder_paths(&self) -> Vec<&str> {
        self.context_refs
            .iter()
            .filter(|r| r.is_folder())
            .map(|r| r.path())
            .collect()
    }

    pub fn symbol_names(&self) -> Vec<&str> {
        self.context_refs
            .iter()
            .filter_map(|r| match r {
                ContextRef::Symbol { name } => Some(name.as_str()),
                _ => None,
            })
            .collect()
    }

    pub fn code_ranges(&self) -> Vec<(&str, u32, u32)> {
        self.context_refs
            .iter()
            .filter_map(|r| match r {
                ContextRef::CodeRange {
                    path,
                    start_line,
                    end_line,
                } => Some((path.as_str(), *start_line, *end_line)),
                _ => None,
            })
            .collect()
    }

    pub fn skill_names(&self) -> Vec<&str> {
        self.context_refs
            .iter()
            .filter_map(|r| match r {
                ContextRef::Skill { name } => Some(name.as_str()),
                _ => None,
            })
            .collect()
    }
}

/// 从 user prompt 提取 `@symbol:` / `@sym:` / 行范围 mention，并从 prompt 中剥离 `@` 标记。
pub fn extract_prompt_context_refs(prompt: &mut String, hints: &mut ContextHints) {
    let chars: Vec<char> = prompt.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let at_start = i == 0 || chars[i - 1].is_whitespace();
        if at_start && chars[i] == '@' {
            let rest: String = chars[i..].iter().collect();
            if let Some((consumed, refs, replacement)) = parse_mention_at(&rest) {
                merge_refs(hints, refs);
                out.push_str(&replacement);
                i += consumed;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    *prompt = out.trim_start().to_string();
}

fn merge_refs(hints: &mut ContextHints, refs: Vec<ContextRef>) {
    for r in refs {
        let dup = hints.context_refs.iter().any(|e| e == &r);
        if !dup {
            hints.context_refs.push(r);
        }
    }
}

fn parse_mention_at(rest: &str) -> Option<(usize, Vec<ContextRef>, String)> {
    let tail = rest.strip_prefix('@')?;
    if tail.starts_with("symbol:") || tail.starts_with("sym:") {
        let prefix_len = if tail.starts_with("symbol:") { 7 } else { 4 };
        let name = take_token(&tail[prefix_len..])?;
        if name.is_empty() {
            return None;
        }
        let consumed = 1 + prefix_len + name.chars().count();
        return Some((consumed, vec![ContextRef::symbol(name)], name.to_string()));
    }
    if let Some((path, start, end, consumed)) = parse_range_mention(tail) {
        let replacement = format!("{path}:{start}-{end}");
        return Some((
            1 + consumed,
            vec![ContextRef::code_range(path.clone(), start, end)],
            replacement,
        ));
    }
    None
}

fn parse_range_mention(tail: &str) -> Option<(String, u32, u32, usize)> {
    if let Some(hash) = tail.find("#L") {
        let path = tail[..hash].trim();
        if path.is_empty() || !looks_like_path(path) {
            return None;
        }
        let after = &tail[hash + 2..];
        let (start_s, rest) = after.split_once('-')?;
        let end_s = rest.strip_prefix('L').or_else(|| rest.strip_prefix('l'))?;
        let start: u32 = start_s.parse().ok()?;
        let end: u32 = end_s
            .trim_end_matches(|c: char| !c.is_ascii_digit())
            .parse()
            .ok()?;
        let consumed = hash + 2 + start_s.len() + 1 + (rest.len());
        return Some((path.to_string(), start, end, consumed));
    }
    if let Some(colon) = tail.rfind(':') {
        let path = tail[..colon].trim();
        let range = tail[colon + 1..].trim();
        if path.is_empty() || !looks_like_path(path) {
            return None;
        }
        let (start_s, end_s) = range.split_once('-')?;
        let start: u32 = start_s.parse().ok()?;
        let end: u32 = end_s
            .trim_end_matches(|c: char| !c.is_ascii_digit())
            .parse()
            .ok()?;
        let consumed = colon + 1 + range.len();
        return Some((path.to_string(), start, end, consumed));
    }
    None
}

fn looks_like_path(token: &str) -> bool {
    token.contains('/') || token.contains('.') || token.contains('\\')
}

fn take_token(s: &str) -> Option<&str> {
    let end = s
        .char_indices()
        .find(|(_, c)| c.is_whitespace() || *c == '@')
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    let token = &s[..end];
    if token.is_empty() {
        None
    } else {
        Some(token.trim_end_matches(|c: char| ".,;:!?)\"]'`".contains(c)))
    }
}

/// 将 `explicit_paths` 中的目录 / wire 编码拆到 `context_refs`，文件保留在 `explicit_paths`。
pub fn normalize_explicit_paths(workspace: &Path, hints: &mut ContextHints) {
    let mut files = Vec::new();
    let mut new_refs = Vec::new();
    for p in hints.explicit_paths.drain(..) {
        if let Some(name) = p.strip_prefix(WIRE_SYMBOL_PREFIX) {
            if !name.is_empty() {
                new_refs.push(ContextRef::symbol(name));
            }
            continue;
        }
        if let Some(rest) = p.strip_prefix(WIRE_RANGE_PREFIX) {
            if let Some((path, start, end)) = parse_wire_range(rest) {
                new_refs.push(ContextRef::code_range(path, start, end));
            }
            continue;
        }
        if let Some(name) = p.strip_prefix(WIRE_SKILL_PREFIX) {
            if !name.is_empty() {
                new_refs.push(ContextRef::Skill {
                    name: name.to_string(),
                });
            }
            continue;
        }
        if is_directory_ref(workspace, &p) {
            let norm = p.trim_end_matches(['/', '\\']).to_string();
            if !new_refs.iter().any(|r| {
                matches!(r, ContextRef::Folder { path } if path.trim_end_matches(['/', '\\']) == norm)
            }) && !hints.context_refs.iter().any(|r| {
                matches!(r, ContextRef::Folder { path } if path.trim_end_matches(['/', '\\']) == norm)
            }) {
                new_refs.push(ContextRef::folder(norm));
            }
        } else {
            files.push(p);
        }
    }
    hints.explicit_paths = files;
    for r in new_refs {
        if !hints.context_refs.iter().any(|e| e == &r) {
            hints.context_refs.push(r);
        }
    }
}

fn parse_wire_range(rest: &str) -> Option<(String, u32, u32)> {
    let (path, range) = rest.rsplit_once('#')?;
    let (start_s, end_s) = range.split_once('-')?;
    let start: u32 = start_s.parse().ok()?;
    let end: u32 = end_s.parse().ok()?;
    Some((path.to_string(), start, end))
}

fn is_directory_ref(workspace: &Path, p: &str) -> bool {
    if p.ends_with('/') || p.ends_with('\\') {
        return true;
    }
    match resolve_in_workspace(workspace, p) {
        Ok(resolved) => resolved.is_dir(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn splits_directory_from_explicit_paths() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        let mut hints = ContextHints {
            explicit_paths: vec!["src/".into(), "README.md".into()],
            ..ContextHints::default()
        };
        normalize_explicit_paths(dir.path(), &mut hints);
        assert_eq!(hints.explicit_paths, vec!["README.md".to_string()]);
        assert_eq!(hints.context_refs.len(), 1);
        assert!(hints.context_refs[0].is_folder());
    }

    #[test]
    fn wire_symbol_and_range_in_explicit_paths() {
        let dir = tempfile::tempdir().unwrap();
        let mut hints = ContextHints {
            explicit_paths: vec![
                "sym:allocate_budget".into(),
                "range:src/lib.rs#10-25".into(),
            ],
            ..ContextHints::default()
        };
        normalize_explicit_paths(dir.path(), &mut hints);
        assert!(hints.explicit_paths.is_empty());
        assert_eq!(hints.symbol_names(), vec!["allocate_budget"]);
        assert_eq!(hints.code_ranges(), vec![("src/lib.rs", 10, 25)]);
    }

    #[test]
    fn extract_symbol_and_range_from_prompt() {
        let mut prompt = "fix @symbol:ContextBudget in @src/a.rs:2-4 please".to_string();
        let mut hints = ContextHints::default();
        extract_prompt_context_refs(&mut prompt, &mut hints);
        assert_eq!(hints.symbol_names(), vec!["ContextBudget"]);
        assert_eq!(hints.code_ranges(), vec![("src/a.rs", 2, 4)]);
        assert!(prompt.contains("ContextBudget"));
        assert!(prompt.contains("src/a.rs:2-4"));
        assert!(!prompt.contains('@'));
    }
}
