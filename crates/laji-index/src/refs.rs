//! 词法级符号引用提取：从源码行扫描标识符，写入 `index_symbol_mentions`。
//!
//! 目标：在不依赖 LSP 的情况下提供跨文件 `find_references` 与更准的 repo map 引用度。
//! 边界：不解析宏展开、不区分类型与值命名空间；字符串/注释内的标识符可能误报。

use std::collections::HashSet;

use crate::tokenize::is_index_term;

/// 单行提取的提及：`(1-based line, symbol as written, lowercase key)`。
pub fn mentions_in_chunk(text: &str, start_line: u32) -> Vec<(u32, String, String)> {
    let mut out = Vec::new();
    let mut seen_line: HashSet<(u32, String)> = HashSet::new();
    for (i, line) in text.lines().enumerate() {
        let line_no = start_line.saturating_add(i as u32);
        for name in identifiers_in_line(line) {
            let key = name.to_lowercase();
            if seen_line.insert((line_no, key.clone())) {
                out.push((line_no, name, key));
            }
        }
    }
    out
}

/// 从一行源码提取标识符（跳过字符串字面量与行注释的粗粒度处理）。
fn identifiers_in_line(line: &str) -> Vec<String> {
    let code = strip_line_comment(line);
    let mut out = Vec::new();
    let mut i = 0;
    let bytes = code.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            i = skip_string(&code, i);
            continue;
        }
        if is_ident_start(bytes[i]) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_ident_part(bytes[i]) {
                i += 1;
            }
            let word = &code[start..i];
            if is_index_term(word) {
                out.push(word.to_string());
            }
            continue;
        }
        i += 1;
    }
    out
}

fn strip_line_comment(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    let mut in_str = None::<char>;
    while let Some(c) = chars.next() {
        if in_str.is_some() {
            out.push(c);
            if c == '\\' {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
                continue;
            }
            if Some(c) == in_str {
                in_str = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            in_str = Some(c);
            out.push(c);
            continue;
        }
        if c == '/' && chars.peek() == Some(&'/') {
            break;
        }
        if c == '#' {
            break;
        }
        out.push(c);
    }
    out
}

fn skip_string(s: &str, start: usize) -> usize {
    let quote = s.as_bytes()[start];
    let mut i = start + 1;
    let bytes = s.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_part(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_calls_and_skips_comment() {
        let text = "fn run() {\n    await_approval(timeout); // await_approval note\n}";
        let m = mentions_in_chunk(text, 10);
        let keys: HashSet<_> = m.iter().map(|(_, _, k)| k.as_str()).collect();
        assert!(keys.contains("run"));
        assert!(keys.contains("await_approval"));
        assert!(keys.contains("timeout"));
    }

    #[test]
    fn skips_string_literals() {
        let line = r#"let state = "await_approval";"#;
        let ids: Vec<_> = identifiers_in_line(line);
        assert!(!ids.iter().any(|w| w == "await_approval"));
        assert!(ids.iter().any(|w| w == "state"));
    }
}
