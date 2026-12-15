//! 从文本抽实体标签（path / topic / tool），供图索引。

use mens0_contract::EntityKind;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct EntityLabel {
    pub kind: EntityKind,
    pub label: String,
}

/// 从单条 semantic / episode 文本抽实体（规则；无 NER 模型）。
pub fn entities_from_text(text: &str) -> Vec<EntityLabel> {
    let mut out = Vec::new();
    for path in extract_path_tokens(text) {
        out.push(EntityLabel {
            kind: EntityKind::Path,
            label: path,
        });
    }
    let lower = text.to_ascii_lowercase();
    for topic in TOPIC_KEYWORDS {
        if lower.contains(topic) {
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

fn extract_path_tokens(text: &str) -> Vec<String> {
    let mut paths = Vec::new();
    for word in text.split(|ch: char| ch.is_whitespace() || ",;()[]{}\"'`，。；：".contains(ch)) {
        // Line ranges are a location inside the file rather than part of its path.
        let w = match word.rsplit_once(':') {
            Some((path, range)) if !range.is_empty()
                && range.bytes().any(|byte| byte.is_ascii_digit())
                && range.bytes().all(|byte| byte.is_ascii_digit() || byte == b'-') => path,
            _ => word,
        };
        if w.contains('/')
            || w.contains('\\')
            || w.ends_with(".rs")
            || w.ends_with(".ts")
            || w.ends_with(".toml")
            || w.ends_with(".md")
            || w.ends_with(".yaml")
            || w.ends_with(".yml")
            || w.ends_with(".sh")
        {
            if w.len() >= 4 && w.len() <= 260 {
                paths.push(w.to_string());
            }
        }
    }
    paths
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
    fn extracts_quoted_file_references_with_line_ranges() {
        let paths = extract_path_tokens("检查`src/ledger.rs:3-9`和 C:\\project\\main.rs:12");
        assert_eq!(paths, ["src/ledger.rs", "C:\\project\\main.rs"]);
    }
}
