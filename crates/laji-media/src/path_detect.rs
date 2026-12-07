//! Claude Code 式：从 user_prompt 提取图片路径。

use std::path::Path;

use laji_core::resolve_in_workspace;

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

/// prompt 里提到、且 workspace 内确实存在的图片路径（去重保序）。
///
/// 从网页 / 文档粘贴正文时，图片的文件名常常跟着纯文本一起进来
/// （语雀就是 `<文件名>.png` 这样的独立一行）。这些 token 只是**看起来**像图片路径，
/// 文件根本不在工作区；把它们当附件处理，用户每贴一篇带图文档就会收到一屏
/// 「附件未纳入本轮：… 找不到文件」。存在的才算附件，不存在的留给正文当普通文字。
pub fn detect_existing_image_paths(workspace: &Path, prompt: &str) -> Vec<String> {
    detect_image_paths_in_prompt(prompt)
        .into_iter()
        .filter(|p| match resolve_in_workspace(workspace, p) {
            Ok(abs) => abs.is_file(),
            Err(_) => false,
        })
        .collect()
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

    #[test]
    fn only_existing_paths_survive_the_filter() {
        let root = std::env::temp_dir().join(format!(
            "laji-path-detect-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/mock.png"), b"png").unwrap();
        // 工作区要先 canonicalize：临时目录在 macOS 上就是 /var → /private/var 的软链接，
        // 直接拿未解析的路径做边界比较会把真实文件当成越界。
        let root = root.canonicalize().unwrap();

        let prompt = "看 docs/mock.png\n1623318234328-058ed9d8-161e-4bf5-bdc5-a973cce6ec5d.png";
        let kept = detect_existing_image_paths(&root, prompt);
        assert_eq!(kept, vec!["docs/mock.png".to_string()]);

        let _ = std::fs::remove_dir_all(&root);
    }
}
