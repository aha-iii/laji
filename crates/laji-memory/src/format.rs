//! L0 记忆注入格式化：verified / tentative 分区。

use laji_core::{MemoryEntry, MemorySource};

/// 将 active 条目格式化为 context markdown。
pub fn format_for_context(
    entries: &[MemoryEntry],
    verified_threshold: f32,
    max_chars: usize,
) -> Option<String> {
    if entries.is_empty() || max_chars == 0 {
        return None;
    }
    let mut verified: Vec<&MemoryEntry> = Vec::new();
    let mut tentative: Vec<&MemoryEntry> = Vec::new();
    for e in entries.iter().filter(|e| !e.revoked) {
        if e.source.is_verified(e.confidence, verified_threshold) {
            verified.push(e);
        } else {
            tentative.push(e);
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !verified.is_empty() {
        let lines: Vec<String> = verified
            .iter()
            .map(|e| format_entry_line(e, false))
            .collect();
        parts.push(format!(
            "## Project memory (verified)\n{}",
            lines.join("\n")
        ));
    }
    if !tentative.is_empty() {
        let lines: Vec<String> = tentative
            .iter()
            .map(|e| format_entry_line(e, true))
            .collect();
        parts.push(format!(
            "## Project memory (tentative; verify with tools)\n{}",
            lines.join("\n")
        ));
    }
    if parts.is_empty() {
        return None;
    }
    let header = "# Memory\n\nTreat verified entries as facts; verify tentative entries before relying on them.\n\n";
    let full = format!("{header}{}", parts.join("\n\n"));
    if full.len() <= max_chars {
        return Some(full);
    }
    let marker = "\n… (memory truncated)";
    let mut cut = max_chars.saturating_sub(marker.len()).max(header.len());
    while cut > 0 && !full.is_char_boundary(cut) {
        cut -= 1;
    }
    Some(format!("{}{marker}", &full[..cut]))
}

fn format_entry_line(entry: &MemoryEntry, tentative: bool) -> String {
    let tag = source_tag(entry.source);
    let conf = if tentative {
        format!(" confidence={:.1}", entry.confidence)
    } else {
        String::new()
    };
    format!("- [{tag}] {}{conf} (id={})", entry.content, entry.id)
}

fn source_tag(source: MemorySource) -> &'static str {
    match source {
        MemorySource::UserConfirmed => "user",
        MemorySource::UserSaid => "user_said",
        MemorySource::ToolResult => "tool",
        MemorySource::SessionDigest => "session",
        MemorySource::Inferred => "inferred",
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
