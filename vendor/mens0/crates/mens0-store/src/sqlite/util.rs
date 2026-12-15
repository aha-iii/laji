use mens0_contract::MemorySource;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn source_str(s: MemorySource) -> &'static str {
    match s {
        MemorySource::UserConfirmed => "user_confirmed",
        MemorySource::UserSaid => "user_said",
        MemorySource::ToolResult => "tool_result",
        MemorySource::SessionDigest => "session_digest",
        MemorySource::Inferred => "inferred",
        MemorySource::Reconsolidation => "reconsolidation",
    }
}

/// FTS 辅助分词；与 `mens0-core::tokenize` 规则一致（store 不依赖 core）。
pub fn tokenize_for_index(text: &str) -> Vec<String> {
    text.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| s.len() >= 2)
        .map(|s| s.to_string())
        .collect()
}

pub fn parse_source(s: String) -> MemorySource {
    match s.as_str() {
        "user_said" => MemorySource::UserSaid,
        "tool_result" => MemorySource::ToolResult,
        "session_digest" => MemorySource::SessionDigest,
        "inferred" => MemorySource::Inferred,
        "reconsolidation" => MemorySource::Reconsolidation,
        _ => MemorySource::UserConfirmed,
    }
}
