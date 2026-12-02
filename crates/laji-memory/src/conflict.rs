//! 相似条目矛盾检测。

use laji_core::MemoryEntry;

/// 若新内容与某 active 条目相似且语义矛盾，返回 `(existing_id, reason)`。
pub fn detect_conflict(new_content: &str, active: &[MemoryEntry]) -> Option<(String, String)> {
    let new_norm = normalize(new_content);
    if new_norm.is_empty() {
        return None;
    }
    for e in active {
        if e.revoked {
            continue;
        }
        let old_norm = normalize(&e.content);
        if similarity(&new_norm, &old_norm) < 0.45 {
            continue;
        }
        if contradicts(&new_norm, &old_norm) {
            return Some((e.id.clone(), format!("contradicts existing: {}", e.content)));
        }
    }
    None
}

fn normalize(s: &str) -> String {
    s.to_ascii_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 2)
        .collect::<Vec<_>>()
        .join(" ")
}

fn tokens(s: &str) -> Vec<String> {
    s.split_whitespace().map(String::from).collect()
}

fn similarity(a: &str, b: &str) -> f32 {
    let ta = tokens(a);
    let tb = tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.iter().filter(|t| tb.contains(t)).count() as f32;
    inter / (ta.len().min(tb.len()) as f32)
}

fn contradicts(a: &str, b: &str) -> bool {
    let pairs = [
        ("wsl", "windows"),
        ("windows", "wsl"),
        ("pnpm", "npm"),
        ("npm", "pnpm"),
        ("postgres", "mysql"),
        ("mysql", "postgres"),
    ];
    for (x, y) in pairs {
        if a.contains(x) && b.contains(y) && !a.contains(y) {
            return true;
        }
    }
    let a_neg = a.contains("not ") || a.contains("never ") || a.contains("don't ");
    let b_neg = b.contains("not ") || b.contains("never ") || b.contains("don't ");
    if a_neg != b_neg && similarity(a, b) > 0.5 {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::MemorySource;

    fn entry(id: &str, content: &str) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: "/w".into(),
            content: content.into(),
            source: MemorySource::UserConfirmed,
            confidence: 1.0,
            created_at_ms: 0,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn detects_tooling_conflict() {
        let active = vec![entry("1", "tests must run in WSL")];
        let c = detect_conflict("tests must run on Windows host only", &active);
        assert!(c.is_some());
    }
}
