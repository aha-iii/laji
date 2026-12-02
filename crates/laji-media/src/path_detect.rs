//! Claude Code 式：从 user_prompt 提取图片路径。

use crate::mime::is_image_extension;

const TRAILING_PUNCT: &str = ".,;:!?)]}'\"`";

fn is_path_like(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token.starts_with('/') || token.contains('\\') {
        return false;
    }
    if token.starts_with("http://") || token.starts_with("https://") {
        return false;
    }
    token.contains('.') || token.contains('/')
}

fn mention_token(raw: &str) -> Option<String> {
    let mut token = raw.trim();
    while let Some(stripped) = token.strip_suffix(TRAILING_PUNCT.chars().next()?) {
        if !TRAILING_PUNCT.contains(stripped.chars().last()?) {
            break;
        }
        token = token.trim_end_matches(|c: char| TRAILING_PUNCT.contains(c));
    }
    for c in TRAILING_PUNCT.chars() {
        token = token.trim_end_matches(c);
    }
    if !is_path_like(token) {
        return None;
    }
    let ext = token.rsplit('.').next()?;
    if !is_image_extension(ext) {
        return None;
    }
    Some(token.to_string())
}

/// 从 prompt 提取 workspace 相对图片路径（去重保序）。
pub fn detect_image_paths_in_prompt(prompt: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in prompt.lines() {
        for word in line.split_whitespace() {
            let w = word.trim_start_matches('@');
            if let Some(p) = mention_token(w) {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
    }
    out
}

/// 从 prompt 移除已检测的图片路径 token（避免 duplicate 文本）。
pub fn strip_detected_image_paths(prompt: &str, paths: &[String]) -> String {
    if paths.is_empty() {
        return prompt.to_string();
    }
    let mut lines: Vec<String> = Vec::new();
    for line in prompt.lines() {
        let mut words: Vec<&str> = line.split_whitespace().collect();
        words.retain(|w| {
            let bare = w
                .trim_start_matches('@')
                .trim_end_matches(|c: char| TRAILING_PUNCT.contains(c));
            !paths
                .iter()
                .any(|p| p == bare || p == *w || *w == format!("@{bare}"))
        });
        if !words.is_empty() {
            lines.push(words.join(" "));
        }
    }
    lines.join("\n").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_image_path_in_prompt() {
        let p = detect_image_paths_in_prompt("see docs/mock.png and fix");
        assert_eq!(p, vec!["docs/mock.png".to_string()]);
    }
}
