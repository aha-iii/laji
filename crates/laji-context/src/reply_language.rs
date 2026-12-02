//! Resolve which natural language the model should use in assistant replies.
//!
//! Priority:
//! 1. Explicit override in the latest user message (`用英文回答`, `answer in Chinese`, …)
//! 2. Script detection on the user message (CJK-heavy → Chinese)
//! 3. Client UI locale (`zh*` → Chinese)
//! 4. English

/// Natural language for user-visible assistant prose (not code identifiers).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplyLanguage {
    En,
    ZhHans,
}

impl ReplyLanguage {
    pub fn guidance(self) -> &'static str {
        match self {
            Self::ZhHans => LANGUAGE_GUIDANCE_ZH,
            Self::En => LANGUAGE_GUIDANCE_EN,
        }
    }
}

const LANGUAGE_GUIDANCE_ZH: &str = r#"# Language
- Reply to the user in Simplified Chinese (简体中文): assistant messages, summaries, plan text, and explanations must be in Chinese.
- Keep code identifiers, file paths, CLI commands, error tokens, and tool syntax in their original form; do not translate those.
- Do not mix English prose with Chinese in the same reply unless quoting code, logs, or the user's exact wording.
- If the user's latest message explicitly requests another language (e.g. "answer in English", "用英文回答"), follow that instruction instead.
"#;

const LANGUAGE_GUIDANCE_EN: &str = r#"# Language
- Reply to the user in English: assistant messages, summaries, plan text, and explanations must be in English.
- Do not mix Chinese prose with English in the same reply unless quoting the user, source material, or identifiers.
- If the user's latest message explicitly requests another language (e.g. "用中文回答", "reply in Chinese"), follow that instruction instead.
"#;

/// Resolve reply language for a run from the latest user prompt and optional UI locale tag.
pub fn resolve(user_prompt: &str, ui_locale: Option<&str>) -> ReplyLanguage {
    if let Some(lang) = explicit_override(user_prompt) {
        return lang;
    }
    if prompt_looks_chinese(user_prompt) {
        return ReplyLanguage::ZhHans;
    }
    if ui_locale_is_chinese(ui_locale) {
        return ReplyLanguage::ZhHans;
    }
    ReplyLanguage::En
}

fn explicit_override(prompt: &str) -> Option<ReplyLanguage> {
    let lower = prompt.to_ascii_lowercase();
    if wants_english(&lower) {
        return Some(ReplyLanguage::En);
    }
    if wants_chinese(prompt) {
        return Some(ReplyLanguage::ZhHans);
    }
    None
}

fn wants_english(lower: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "answer in english",
        "reply in english",
        "respond in english",
        "use english",
        "speak english",
        "in english please",
        "用英文",
        "用英语",
        "英文回答",
        "英语回答",
        "请用英文",
        "请用英语",
    ];
    NEEDLES.iter().any(|n| lower.contains(n))
}

fn wants_chinese(prompt: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "用中文",
        "请用中文",
        "中文回答",
        "简体中文",
        "回复用中文",
        "answer in chinese",
        "reply in chinese",
        "respond in chinese",
        "use chinese",
        "in chinese please",
    ];
    let lower = prompt.to_ascii_lowercase();
    NEEDLES
        .iter()
        .any(|n| prompt.contains(n) || lower.contains(n))
}

fn prompt_looks_chinese(prompt: &str) -> bool {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut cjk = 0u32;
    let mut letters = 0u32;
    for ch in trimmed.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else if ch.is_alphabetic() {
            letters += 1;
        }
    }
    if cjk >= 4 {
        return true;
    }
    let denom = cjk + letters;
    denom > 0 && (cjk * 100 / denom) >= 25
}

fn is_cjk(ch: char) -> bool {
    matches!(ch,
        '\u{4E00}'..='\u{9FFF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{F900}'..='\u{FAFF}'
    )
}

fn ui_locale_is_chinese(locale: Option<&str>) -> bool {
    locale
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .is_some_and(|s| s.to_ascii_lowercase().starts_with("zh"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_chinese_wins_over_english_prompt() {
        assert_eq!(
            resolve("fix the bug, 用中文回答", None),
            ReplyLanguage::ZhHans
        );
    }

    #[test]
    fn explicit_english_wins_over_chinese_ui() {
        assert_eq!(
            resolve("修复这个 bug，answer in English", Some("zh-CN")),
            ReplyLanguage::En
        );
    }

    #[test]
    fn chinese_prompt_without_ui() {
        assert_eq!(
            resolve("帮我在 ai_incident.rs 里加一个空测试", None),
            ReplyLanguage::ZhHans
        );
    }

    #[test]
    fn english_prompt_without_ui() {
        assert_eq!(
            resolve("Add an empty test to ai_incident.rs", None),
            ReplyLanguage::En
        );
    }

    #[test]
    fn ui_locale_zh_for_short_english_prompt() {
        assert_eq!(resolve("fix typo", Some("zh-CN")), ReplyLanguage::ZhHans);
    }

    #[test]
    fn empty_ui_falls_back_to_english() {
        assert_eq!(resolve("run tests", Some("")), ReplyLanguage::En);
    }
}
