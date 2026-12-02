//! 记忆 recall 用词法 token（与 index 规则近似，避免 crate 依赖）。
//!
//! 切词口径决定了 recall 的可用性上限，这里有一条**关键实测结论**：CJK 没有空格分词，
//! 旧实现按「非字母数字即分隔符」切分，会把整段中文当成**一个** token，而
//! [`crate::recall::plan_injection`] 的打分是精确相等匹配——中文 query 与中文记忆条目
//! 因此永远不相交（见 `docs/design/memory-architecture-review.md` §3.2）。
//!
//! 现在的口径：
//! - 拉丁 / 数字串：按 camelCase 再切，子词与整串都保留（小写化）；
//! - CJK 串：切成相邻字符 **bigram**。bigram 不需要词典、零依赖，对「同一句话里换一种问法」
//!   这种最常见的召回场景足够；真正的语义召回交给 mens0 的混合检索。

/// 把文本切成 recall 用 token（已排序去重）。
pub fn tokenize(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for run in text.split(|c: char| !c.is_alphanumeric()) {
        push_run_tokens(run, &mut out);
    }
    out.retain(|t| {
        t.len() >= 2 && !t.chars().all(|c| c.is_ascii_digit()) && !STOPWORDS.contains(&t.as_str())
    });
    out.sort();
    out.dedup();
    out
}

/// 单个「字母数字连续段」的 token 化：先按 CJK / 非 CJK 分段，再分别处理。
fn push_run_tokens(run: &str, out: &mut Vec<String>) {
    let mut segment = String::new();
    let mut segment_is_cjk: Option<bool> = None;
    for ch in run.chars() {
        let is_cjk = is_cjk(ch);
        match segment_is_cjk {
            Some(prev) if prev == is_cjk => segment.push(ch),
            Some(prev) => {
                flush_segment(&mut segment, prev, out);
                segment.push(ch);
                segment_is_cjk = Some(is_cjk);
            }
            None => {
                segment.push(ch);
                segment_is_cjk = Some(is_cjk);
            }
        }
    }
    if let Some(prev) = segment_is_cjk {
        flush_segment(&mut segment, prev, out);
    }
}

fn flush_segment(segment: &mut String, is_cjk: bool, out: &mut Vec<String>) {
    if segment.is_empty() {
        return;
    }
    if is_cjk {
        push_cjk_bigrams(segment, out);
    } else {
        for part in split_camel(segment) {
            out.push(part.to_ascii_lowercase());
        }
    }
    segment.clear();
}

/// CJK 段 → 相邻字符 bigram；单字段保留原字符（可能是用户有意使用的简称）。
fn push_cjk_bigrams(segment: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = segment.chars().collect();
    if chars.len() == 1 {
        out.push(chars[0].to_string());
        return;
    }
    for window in chars.windows(2) {
        out.push(window.iter().collect());
    }
}

/// 是否按 CJK 处理（汉文各平面 + 假名 + 韩文音节）。
fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF        // 平假名 / 片假名
            | 0x3400..=0x4DBF  // CJK 扩展 A
            | 0x4E00..=0x9FFF  // CJK 统一表意
            | 0xF900..=0xFAFF  // CJK 兼容表意
            | 0xAC00..=0xD7AF  // 韩文音节
            | 0x20000..=0x2FA1F // CJK 扩展 B 及以后
    )
}

fn split_camel(s: &str) -> Vec<&str> {
    if s.is_empty() {
        return vec![];
    }
    if s.chars().any(|c| c.is_uppercase()) && s.chars().any(|c| c.is_lowercase()) {
        let mut parts = Vec::new();
        let mut start_byte = 0;
        let char_bytes: Vec<(usize, char)> = s.char_indices().collect();
        for i in 1..char_bytes.len() {
            let (curr_byte, curr) = char_bytes[i];
            let (_, prev) = char_bytes[i - 1];
            if curr.is_uppercase() && prev.is_lowercase() {
                parts.push(&s[start_byte..curr_byte]);
                start_byte = curr_byte;
            }
        }
        parts.push(&s[start_byte..]);
        parts
    } else {
        vec![s]
    }
}

#[cfg(test)]
mod tests {
    use super::tokenize;

    #[test]
    fn split_camel_mixed_cjk_and_pascal_case_does_not_panic() {
        let tokens = tokenize("帮我改下DemoAccountController");
        assert!(!tokens.is_empty());
        assert!(tokens.contains(&"account".to_string()));
        assert!(tokens.contains(&"controller".to_string()));
    }

    #[test]
    fn split_camel_ascii_pascal_case() {
        let tokens = tokenize("DemoAccountController");
        assert!(tokens.contains(&"demo".to_string()));
        assert!(tokens.contains(&"account".to_string()));
        assert!(tokens.contains(&"controller".to_string()));
    }

    #[test]
    fn cjk_question_and_statement_share_bigrams() {
        // 回归：中文 query 必须与中文条目相交，否则 recall_min_score 会把条目全部滤掉。
        let query = tokenize("部署方式是什么");
        let entry = tokenize("项目的部署方式是 WSL 里跑 cargo");
        assert!(
            query.iter().any(|t| entry.contains(t)),
            "query={query:?} entry={entry:?}"
        );
    }

    #[test]
    fn cjk_single_char_is_kept() {
        assert_eq!(tokenize("酶"), vec!["酶".to_string()]);
    }

    #[test]
    fn digits_are_dropped() {
        assert!(tokenize("123 456").is_empty());
    }
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "use", "using", "are", "was", "not",
    "but", "have", "has", "will", "when", "where", "which", "what", "how", "project", "session",
];
