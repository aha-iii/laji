//! L0 记忆注入格式化：verified / tentative 分区。

use laji_core::{MemoryEntry, MemorySource};

/// 将 active 条目格式化为 context markdown。
pub fn format_for_context(
    entries: &[MemoryEntry],
    verified_threshold: f32,
    max_chars: usize,
) -> Option<String> {
    let active: Vec<_> = entries.iter().filter(|entry| !entry.revoked).collect();
    let (verified, tentative): (Vec<_>, Vec<_>) = active.into_iter().partition(|entry| {
        entry.source.is_verified(entry.confidence, verified_threshold)
    });
    let mut sections = Vec::new();
    let mut remaining = max_chars;
    for entry in verified.into_iter().chain(tentative) {
        let section = format_fact(entry, verified_threshold);
        let needed = section.chars().count() + if sections.is_empty() { 0 } else { 2 };
        if needed <= remaining {
            sections.push(section);
            remaining -= needed;
        }
    }
    (!sections.is_empty()).then(|| sections.join("\n\n"))
}

pub fn format_fact(entry: &MemoryEntry, verified_threshold: f32) -> String {
    let status = if entry.source.is_verified(entry.confidence, verified_threshold) {
        "verified"
    } else {
        "tentative; verify before relying on it"
    };
    let fact = entry.content.lines().map(|line| format!("> {line}"))
        .collect::<Vec<_>>().join("\n");
    format!(
        "# Memory fact {}\n\n{} ({status})\n{fact}",
        entry.id,
        source_tag(entry.source),
    )
}

fn source_tag(source: MemorySource) -> &'static str {
    match source {
        MemorySource::UserConfirmed => "user",
        MemorySource::UserSaid => "user_said",
        MemorySource::ToolResult => "tool",
        MemorySource::SessionDigest => "session",
        MemorySource::Inferred => "inferred",
        MemorySource::Reconsolidation => "reconsolidation",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::MemorySource;

    fn entry(content: &str, source: MemorySource, confidence: f32) -> MemoryEntry {
        MemoryEntry {
            id: "id1".into(),
            workspace_id: "/ws".into(),
            content: content.into(),
            source,
            confidence,
            created_at_ms: 0,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn splits_verified_and_tentative() {
        let entries = vec![
            entry("use WSL", MemorySource::UserConfirmed, 1.0),
            entry("maybe redis", MemorySource::SessionDigest, 0.7),
        ];
        let s = format_for_context(&entries, 0.9, 4000).unwrap();
        assert!(s.contains("verified"));
        assert!(s.contains("tentative"));
        assert!(s.contains("use WSL"));
    }
}
