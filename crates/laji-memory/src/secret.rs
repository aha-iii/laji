//! 写入前 secret 扫描（轻量 pattern，非完整 DLP）。

/// 命中则拒绝写入 memory。
pub fn looks_like_secret(content: &str) -> Option<&'static str> {
    let lower = content.to_ascii_lowercase();
    if lower.contains("api_key") || lower.contains("apikey") {
        return Some("content references api_key");
    }
    if lower.contains("password") || lower.contains("secret") || lower.contains("token") {
        if content.len() > 40 && content.chars().any(|c| c.is_ascii_alphanumeric()) {
            return Some("content may contain credentials");
        }
    }
    if content.starts_with("sk-") && content.len() > 20 {
        return Some("OpenAI-style key pattern");
    }
    if content.starts_with("ghp_") || content.starts_with("github_pat_") {
        return Some("GitHub token pattern");
    }
    if content.contains("AKIA") && content.len() > 16 {
        return Some("AWS key pattern");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_obvious_secrets() {
        assert!(looks_like_secret("api_key=sk-abc123xyz789012345678").is_some());
        assert!(looks_like_secret("normal build uses WSL").is_none());
    }
}
