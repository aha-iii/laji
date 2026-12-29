//! 从文本抽实体标签（path / topic / tool），供图索引。

use crate::recall_terms::contains_phrase;
use mens0_contract::EntityKind;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct EntityLabel {
    pub kind: EntityKind,
    pub label: String,
}

/// 从单条 semantic / episode 文本抽实体（规则；无 NER 模型）。
pub fn entities_from_text(text: &str) -> Vec<EntityLabel> {
    let mut out = Vec::new();
    for path in path_tokens(text) {
        out.push(EntityLabel {
            kind: EntityKind::Path,
            label: path.to_owned(),
        });
    }
    let lower = query_without_paths(text).to_ascii_lowercase();
    for topic in TOPIC_KEYWORDS {
        if contains_phrase(&lower, topic) {
            out.push(EntityLabel {
                kind: EntityKind::Topic,
                label: (*topic).to_string(),
            });
        }
    }
    dedup_labels(out)
}

const TOPIC_KEYWORDS: &[&str] = &[
    "cargo",
    "wsl",
    "mens0",
    "laji",
    "postgres",
    "docker",
    "pnpm",
    "npm",
    "typescript",
    "rust",
    "migration",
    "memory",
    "grpc",
    "mcp",
];

fn path_delimiter(ch: char) -> bool {
    ch.is_whitespace() || ",;()[]{}\"'`，。；：?!？！".contains(ch)
}

fn path_token(word: &str) -> Option<&str> {
    // Keep punctuation and adjacent Chinese prose outside file locations.
    let word = word.trim_end_matches(['.', ':']);
    let han = |ch: char| matches!(ch, '一'..='鿿');
    let bare = word.trim_matches(han);
    let word = if bare.len() < word.len()
        && bare.is_ascii()
        && bare.contains('.')
        && !bare.starts_with(['/', '\\', '.'])
    {
        bare
    } else {
        word
    };
    let w = match word.rsplit_once(':') {
        Some((path, range))
            if range.bytes().any(|b| b.is_ascii_digit())
                && range.bytes().all(|b| b.is_ascii_digit() || b == b'-') =>
        {
            path
        }
        _ => word,
    };
    if !(4..=260).contains(&w.len()) {
        return None;
    }
    let file = w.rsplit_once('.').is_some_and(|(name, ext)| {
        !name.is_empty()
            && matches!(
                ext,
                "rs" | "ts"
                    | "toml"
                    | "md"
                    | "yaml"
                    | "yml"
                    | "sh"
                    | "py"
                    | "js"
                    | "tsx"
                    | "jsx"
                    | "go"
                    | "java"
                    | "c"
                    | "cpp"
                    | "h"
                    | "cs"
                    | "kt"
                    | "swift"
                    | "json"
                    | "sql"
            )
    });
    // Common slash-separated abbreviations (CI/CD, HTTP/HTTPS) still provide
    // useful lexical terms. Keep qualified and absolute paths intact.
    let acronym = w.split_once('/').is_some_and(|(a, b)| {
        !a.is_empty()
            && !b.is_empty()
            && (a.bytes().chain(b.bytes()).all(|c| c.is_ascii_uppercase())
                || a.chars().chain(b.chars()).all(han)
                || w.eq_ignore_ascii_case("ci/cd")
                || w.eq_ignore_ascii_case("http/https"))
    });
    (file || (!acronym && w.contains(['/', '\\']))).then_some(w)
}

pub(crate) fn path_tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(path_delimiter).filter_map(path_token)
}

/// A filename is one lookup key. Standalone path components like src and
/// rs must not independently match every Rust file in the workspace.
pub(crate) fn query_without_paths(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains(['/', '\\', '.']) {
        return text.into();
    }
    if path_tokens(text).next().is_none() {
        return text.into();
    }
    let mut words = Vec::new();
    for word in text.split(path_delimiter).filter(|s| !s.is_empty()) {
        if let Some(path) = path_token(word) {
            // Retain context even when no spaces separate the path and prose.
            if let Some((before, after)) = word.split_once(path) {
                let after = after
                    .trim_start_matches(|c: char| c.is_ascii_digit() || matches!(c, ':' | '-'));
                words.extend(
                    [before, after]
                        .into_iter()
                        .filter(|s| s.chars().any(char::is_alphabetic)),
                );
            }
        } else {
            words.push(word);
        }
    }
    words.join(" ").into()
}

fn dedup_labels(mut v: Vec<EntityLabel>) -> Vec<EntityLabel> {
    v.sort_by(|a, b| a.label.cmp(&b.label));
    v.dedup();
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_and_topics_have_separate_boundaries() {
        let text = "CI/CD 检查 `src/rust/main.rs:3-4` 和 src/npm/config.json";
        assert_eq!(
            query_without_paths(text)
                .split_whitespace()
                .collect::<Vec<_>>(),
            ["CI/CD", "检查", "和"]
        );
        assert!(entities_from_text(text)
            .iter()
            .all(|e| e.kind == EntityKind::Path));
        assert_eq!(query_without_paths("测试 npm ci"), "测试 npm ci");
    }

    #[test]
    fn prose_and_punctuation_surrounding_paths_still_work() {
        let text = "检查src/api/mod.rs:22的状态？ src/config.toml. 中文/手册.md";
        assert_eq!(
            path_tokens(text).collect::<Vec<_>>(),
            ["src/api/mod.rs", "src/config.toml", "中文/手册.md"]
        );
        assert_eq!(query_without_paths(text), "检查 的状态");
        assert_eq!(query_without_paths("ci/cd 登录/注册"), "ci/cd 登录/注册");
    }

    #[test]
    fn extracts_quoted_file_references_with_line_ranges() {
        let paths: Vec<_> =
            path_tokens("检查`src/ledger.rs:3-9`和 C:\\project\\main.rs:12").collect();
        assert_eq!(paths, ["src/ledger.rs", "C:\\project\\main.rs"]);
    }
}
