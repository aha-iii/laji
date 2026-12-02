//! 从用户自然语言 prompt 提取检索 / grep 关键词（规则层，零 LLM 成本）。
//!
//! 供 `query_refine`（索引预检索）与 runtime `bootstrap_explore`（宿主只读探索）共用。

use laji_context::ContextHints;

/// grep / 单条检索 query 的最大字符数；避免整句 prompt 当作 pattern。
pub const MAX_TERM_CHARS: usize = 32;
/// 预检索 multi-query 上限。
pub const MAX_SEARCH_QUERIES: usize = 5;

/// 从 prompt 提取短检索词（API slug、中文业务词、标识符、引号内容）。
pub fn extract_search_terms(prompt: &str) -> Vec<String> {
    let mut out = Vec::new();
    let lower = prompt.to_lowercase();

    for slug in extract_api_slugs(prompt) {
        push_term(&mut out, &slug);
    }
    for needle in zh_grep_needles(prompt) {
        push_term(&mut out, &needle);
    }
    for word in prompt.split_whitespace() {
        let w = word.trim_matches(|c: char| {
            !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.' && c != '/'
        });
        if w.len() < 3 || w.len() > MAX_TERM_CHARS {
            continue;
        }
        if is_ascii_stopword(w) {
            continue;
        }
        if w.contains('/')
            || w.contains('.')
            || w.chars().any(|c| c.is_uppercase())
            || w.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            push_term(&mut out, w);
        }
    }
    for quoted in extract_quoted(prompt) {
        push_term(&mut out, &quoted);
    }
    for token in [
        "Controller",
        "Service",
        "pinglose",
        "ping",
        "export",
        "import",
        "grid",
        "subgrid",
    ] {
        if lower.contains(&token.to_lowercase()) {
            push_term(&mut out, token);
        }
    }
    out
}

/// 规则层：归纳出用于索引预检索的 query 列表（multi-query RRF）。
pub fn heuristic_search_queries(user_prompt: &str, hints: &ContextHints) -> Vec<String> {
    let mut out = Vec::new();
    let trimmed = user_prompt.trim();
    if trimmed.is_empty() {
        return out;
    }

    let cleaned = clean_prompt_for_search(trimmed);
    if !cleaned.is_empty() {
        push_unique(&mut out, cleaned);
    }

    for term in extract_search_terms(trimmed) {
        push_unique(&mut out, term);
    }

    for path in hints.open_files.iter().chain(hints.explicit_paths.iter()) {
        let p = path.trim();
        if p.is_empty() {
            continue;
        }
        if let Some(base) = path_basename(p) {
            push_unique(&mut out, base);
        }
        push_unique(&mut out, p.to_string());
    }
    for r in &hints.context_refs {
        match r {
            laji_context::ContextRef::Symbol { name } => {
                push_unique(&mut out, name.clone());
            }
            laji_context::ContextRef::Folder { path }
            | laji_context::ContextRef::CodeRange { path, .. } => {
                let p = path.trim();
                if p.is_empty() {
                    continue;
                }
                if let Some(base) = path_basename(p) {
                    push_unique(&mut out, base);
                }
                push_unique(&mut out, p.to_string());
            }
            laji_context::ContextRef::Skill { name } => {
                push_unique(&mut out, name.clone());
            }
        }
    }

    // 短 prompt 保留原文作为一条 query（BM25 对完整问句有时仍有效）。
    if trimmed.chars().count() <= 120 {
        push_unique(&mut out, trimmed.to_string());
    }

    out.truncate(MAX_SEARCH_QUERIES);
    out
}

/// 去掉口语填充词，保留任务语义（仅用于检索 query，不改写 user 消息）。
pub fn clean_prompt_for_search(prompt: &str) -> String {
    let mut s = prompt.to_string();
    const ZH_FILLERS: &[&str] = &[
        "帮我",
        "请帮",
        "麻烦",
        "能不能",
        "可不可以",
        "请问",
        "我想",
        "我需要",
        "帮忙",
        "看一下",
        "看看",
        "查一下",
        "了解下",
        "告诉我",
        "解释下",
        "解释一下",
    ];
    const EN_FILLERS: &[&str] = &[
        "please ",
        "help me ",
        "can you ",
        "could you ",
        "would you ",
        "i want to ",
        "i need to ",
        "tell me ",
        "explain ",
        "show me ",
    ];
    for f in ZH_FILLERS {
        s = s.replace(f, "");
    }
    let lower = s.to_ascii_lowercase();
    for f in EN_FILLERS {
        if let Some(rest) = lower.strip_prefix(f) {
            s = rest.to_string();
            break;
        }
    }
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

/// prompt 中的文件路径（`src/Foo.tsx`）。
pub fn extract_prompt_paths(prompt: &str) -> Vec<String> {
    const SUFFIXES: &[&str] = &[
        ".tsx", ".ts", ".jsx", ".js", ".css", ".rs", ".go", ".java", ".py", ".md", ".json",
        ".yaml", ".yml", ".toml",
    ];
    let mut out = Vec::new();
    for raw in prompt.split_whitespace() {
        let token = raw.trim_matches(|c: char| {
            matches!(
                c,
                '`' | '\'' | '"' | '(' | ')' | '（' | '）' | '，' | '。' | '；' | ';' | ','
            )
        });
        if !token.contains('/') {
            continue;
        }
        if !SUFFIXES.iter().any(|s| token.ends_with(s)) {
            continue;
        }
        push_unique(&mut out, token.to_string());
    }
    out
}

pub fn truncate_term(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() <= MAX_TERM_CHARS {
        return t.to_string();
    }
    t.chars().take(MAX_TERM_CHARS).collect()
}

/// bootstrap 用：API / 中文词回退 grep。
pub fn fallback_grep_terms(prompt: &str) -> Vec<String> {
    let mut out = Vec::new();
    for slug in extract_api_slugs(prompt) {
        push_term(&mut out, &slug);
    }
    for needle in zh_grep_needles(prompt) {
        push_term(&mut out, &needle);
    }
    if prompt.contains("接口") {
        push_term(&mut out, "Controller");
    }
    if out.is_empty() {
        push_term(&mut out, "export");
    }
    out.truncate(2);
    out
}

fn extract_api_slugs(prompt: &str) -> Vec<String> {
    let mut out = Vec::new();
    for segment in prompt.split('/') {
        let slug: String = segment
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if slug.len() >= 3 {
            push_unique(&mut out, slug);
        }
        let mixed: String = segment
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        if mixed.len() >= 3 {
            push_unique(&mut out, mixed);
        }
    }
    out
}

fn zh_grep_needles(prompt: &str) -> Vec<String> {
    const NEEDLES: &[&str] = &[
        "子网格",
        "网格",
        "导出",
        "导入",
        "功能",
        "接口",
        "组件",
        "模块",
        "数据",
        "表格",
        "列表",
        "字段",
        "表单",
        "按钮",
        "权限",
        "登录",
        "配置",
        "路由",
        "页面",
        "视图",
        "模型",
        "实体",
    ];
    NEEDLES
        .iter()
        .filter(|n| prompt.contains(*n))
        .map(|s| (*s).to_string())
        .collect()
}

fn push_term(out: &mut Vec<String>, raw: &str) {
    let s = raw.trim();
    if s.len() < 2 {
        return;
    }
    let chars: usize = s.chars().count();
    if chars > MAX_TERM_CHARS {
        return;
    }
    let cjk = s
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .count();
    if cjk > 6 {
        return;
    }
    push_unique(out, s.to_string());
}

fn extract_quoted(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' || c == '\'' || c == '`' {
            let mut buf = String::new();
            for ch in chars.by_ref() {
                if ch == c {
                    break;
                }
                buf.push(ch);
            }
            if !buf.is_empty() {
                out.push(buf);
            }
        }
    }
    out
}

pub fn push_unique(out: &mut Vec<String>, s: String) {
    if s.trim().is_empty() {
        return;
    }
    if !out.iter().any(|x| x.eq_ignore_ascii_case(&s)) {
        out.push(s);
    }
}

fn path_basename(path: &str) -> Option<String> {
    let name = path.rsplit(['/', '\\']).next()?.trim();
    if name.is_empty() || name == "." {
        return None;
    }
    Some(name.to_string())
}

fn is_ascii_stopword(w: &str) -> bool {
    matches!(
        w.to_ascii_lowercase().as_str(),
        "this"
            | "that"
            | "with"
            | "from"
            | "have"
            | "please"
            | "help"
            | "need"
            | "want"
            | "make"
            | "file"
            | "code"
            | "the"
            | "and"
            | "for"
            | "are"
            | "was"
            | "what"
            | "when"
            | "where"
            | "which"
            | "how"
            | "can"
            | "about"
            | "into"
            | "your"
            | "you"
            | "our"
            | "also"
            | "just"
            | "some"
            | "than"
            | "then"
            | "will"
            | "been"
            | "does"
            | "did"
            | "use"
            | "not"
            | "but"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_strips_chinese_fillers() {
        let q = clean_prompt_for_search("帮我在登录页加一个导出功能");
        assert!(!q.contains("帮我"));
        assert!(q.contains("登录"));
    }

    #[test]
    fn heuristic_includes_terms_not_full_sentence() {
        let hints = ContextHints::default();
        let qs = heuristic_search_queries("帮我写个功能，导出子网格的数据", &hints);
        assert!(qs
            .iter()
            .any(|q| q.contains("子网格") || q.contains("导出")));
        assert!(!qs.iter().any(|q| q.contains("帮我写个功能")));
    }

    #[test]
    fn heuristic_uses_open_files() {
        let hints = ContextHints {
            open_files: vec!["src/loop.rs".into()],
            ..Default::default()
        };
        let qs = heuristic_search_queries("fix the bug", &hints);
        assert!(qs.iter().any(|q| q.contains("loop.rs")));
    }
}
