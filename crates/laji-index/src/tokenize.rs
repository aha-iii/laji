//! 词法索引的 token 化：面向标识符而非自然语言。
//!
//! 规则（对文档与查询一致，否则无法匹配）：
//! 1. 按非字母数字字符切分（`_`、`-`、`.`、`::` 等均为分隔）；
//! 2. camelCase / PascalCase / 数字边界再切一次（`parseHTTPHeader` → parse, http, header）；
//! 3. 复合标识符同时保留整体形式（`parsehttpheader`），使精确名匹配得到更高权重；
//! 4. 全部小写；丢弃长度 < 2、纯数字、停用词。

use std::collections::HashMap;

/// 英语常见虚词 + 各语言高频关键字：出现在几乎所有块里，对区分度没有贡献。
const STOPWORDS: &[&str] = &[
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "are",
    "was",
    "not",
    "but",
    "you",
    "all",
    "any",
    "can",
    "has",
    "have",
    "its",
    "our",
    "out",
    "use",
    "will",
    "when",
    "where",
    "which",
    "what",
    "how",
    "does",
    "did",
    "fn",
    "let",
    "mut",
    "pub",
    "const",
    "static",
    "return",
    "if",
    "else",
    "match",
    "while",
    "loop",
    "for",
    "in",
    "as",
    "impl",
    "struct",
    "enum",
    "trait",
    "mod",
    "self",
    "super",
    "crate",
    "where",
    "type",
    "true",
    "false",
    "none",
    "some",
    "ok",
    "err",
    "new",
    "def",
    "class",
    "import",
    "pass",
    "lambda",
    "elif",
    "try",
    "except",
    "finally",
    "with",
    "yield",
    "func",
    "var",
    "package",
    "range",
    "nil",
    "go",
    "defer",
    "chan",
    "map",
    "function",
    "export",
    "default",
    "async",
    "await",
    "await",
    "null",
    "undefined",
    "void",
    "interface",
    "extends",
    "implements",
    "public",
    "private",
    "protected",
    "readonly",
    "string",
    "number",
    "boolean",
    "int",
    "bool",
    "str",
    "usize",
    "u32",
    "u64",
    "i32",
    "i64",
    "f32",
    "f64",
    "vec",
    "option",
    "result",
    "get",
    "set",
    "value",
    "values",
    "data",
    "item",
    "items",
    "list",
    "name",
];

fn is_stopword(t: &str) -> bool {
    STOPWORDS.contains(&t)
}

/// 把一段文本切成小写 token 序列（含重复，供 TF 统计）。
pub fn tokenize(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in text.split(|c: char| !c.is_alphanumeric()) {
        if raw.is_empty() {
            continue;
        }
        let parts = split_identifier(raw);
        if parts.len() > 1 {
            let whole = raw.to_lowercase();
            if accept(&whole) {
                out.push(whole);
            }
        }
        for p in parts {
            if accept(&p) {
                out.push(p);
            }
        }
    }
    out
}

/// 词频表；`token_count` = 全部 token 数（BM25 文档长度）。
pub fn term_frequencies(text: &str) -> (HashMap<String, u32>, u32) {
    let tokens = tokenize(text);
    let n = tokens.len() as u32;
    let mut tf: HashMap<String, u32> = HashMap::new();
    for t in tokens {
        *tf.entry(t).or_insert(0) += 1;
    }
    (tf, n)
}

fn accept(t: &str) -> bool {
    t.len() >= 2 && !t.chars().all(|c| c.is_ascii_digit()) && !is_stopword(t)
}

/// 标识符是否应写入符号引用表（与 [`tokenize`] 停用词一致）。
pub fn is_index_term(s: &str) -> bool {
    accept(&s.to_lowercase())
}

/// camelCase / PascalCase / 字母-数字边界切分；结果小写。
/// 连续大写视为缩写词：`HTTPServer` → [http, server]。
fn split_identifier(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut parts = Vec::new();
    let mut start = 0usize;
    for i in 1..chars.len() {
        let prev = chars[i - 1];
        let cur = chars[i];
        let next = chars.get(i + 1).copied();
        let boundary = (prev.is_lowercase() && cur.is_uppercase())
            || (prev.is_ascii_digit() != cur.is_ascii_digit())
            || (prev.is_uppercase()
                && cur.is_uppercase()
                && next.map(|n| n.is_lowercase()).unwrap_or(false));
        if boundary {
            parts.push(chars[start..i].iter().collect::<String>().to_lowercase());
            start = i;
        }
    }
    parts.push(chars[start..].iter().collect::<String>().to_lowercase());
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_camel_snake_and_keeps_whole() {
        let t = tokenize("fn parseHTTPHeader(context_budget: ContextBudget) -> u32");
        assert!(t.contains(&"parse".into()));
        assert!(t.contains(&"http".into()));
        assert!(t.contains(&"header".into()));
        assert!(t.contains(&"parsehttpheader".into()));
        assert!(t.contains(&"context".into()));
        assert!(t.contains(&"budget".into()));
        assert!(t.contains(&"contextbudget".into()));
        assert!(!t.contains(&"fn".into()), "keyword is a stopword");
        assert!(!t.contains(&"u32".into()));
    }

    #[test]
    fn drops_short_numeric_and_stopwords() {
        let t = tokenize("a 1 42 the x9 return");
        assert_eq!(t, vec!["x9".to_string()]);
    }

    #[test]
    fn frequencies_count_duplicates() {
        let (tf, n) = term_frequencies("alpha beta alpha");
        assert_eq!(tf["alpha"], 2);
        assert_eq!(tf["beta"], 1);
        assert_eq!(n, 3);
    }
}
