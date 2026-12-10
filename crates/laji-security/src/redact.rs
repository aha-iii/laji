//! 轻量级 DLP 秘钥脱敏（纯标准库线性扫描，零额外依赖）。
//!
//! 用于工具输出（`run_terminal` / `web_fetch` / `mcp:*`）与审计日志 `audit.jsonl`，
//! 防止环境变量打印或误读凭据文件把明文 API Key / Token / 私钥发往第三方模型或落盘。

use std::borrow::Cow;

/// 高置信度厂商凭据前缀（命中后连续 token 字符 ≥ `min_tail` 即脱敏）。
const VENDOR_PREFIXES: &[(&str, usize)] = &[
    ("sk-ant-", 16),
    ("sk-proj-", 16),
    ("sk-", 20),
    ("github_pat_", 20),
    ("ghp_", 20),
    ("gho_", 20),
    ("ghs_", 20),
    ("ghu_", 20),
    ("AKIA", 16),
    ("ASIA", 16),
    ("AIza", 30),
    ("xoxb-", 16),
    ("xoxp-", 16),
    ("xoxa-", 16),
    ("xoxr-", 16),
    ("xoxs-", 16),
    ("glpat-", 16),
    ("npm_", 20),
];

/// 对文本中的高置信度凭据做就地脱敏；未命中时零拷贝返回 `Cow::Borrowed`。
pub fn redact_secrets(input: &str) -> Cow<'_, str> {
    if input.is_empty() {
        return Cow::Borrowed(input);
    }
    let step1 = redact_pem_blocks(input);
    let step2 = redact_vendor_and_bearer(&step1);
    let step3 = redact_env_assignments(&step2);
    if matches!(step1, Cow::Borrowed(_))
        && matches!(step2, Cow::Borrowed(_))
        && matches!(step3, Cow::Borrowed(_))
    {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(step3.into_owned())
    }
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/' | b'+' | b'=')
}

fn is_prefix_boundary(bytes: &[u8], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = bytes[idx - 1];
    !(prev.is_ascii_alphanumeric() || prev == b'_')
}

fn redact_pem_blocks(input: &str) -> Cow<'_, str> {
    const BEGIN: &str = "-----BEGIN ";
    const PRIV_MARK: &str = "PRIVATE KEY-----";
    const END: &str = "-----END ";
    if !input.contains(PRIV_MARK) {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut changed = false;
    while let Some(rel) = input[cursor..].find(BEGIN) {
        let start = cursor + rel;
        let line_end = input[start..]
            .find('\n')
            .map(|i| start + i)
            .unwrap_or(input.len());
        if input[start..line_end].contains(PRIV_MARK) {
            out.push_str(&input[cursor..start]);
            out.push_str("[REDACTED_PRIVATE_KEY]");
            changed = true;
            if let Some(end_rel) = input[line_end..].find(END) {
                let end_start = line_end + end_rel;
                let end_line_end = input[end_start..]
                    .find('\n')
                    .map(|i| end_start + i)
                    .unwrap_or(input.len());
                cursor = end_line_end;
            } else {
                cursor = input.len();
                break;
            }
        } else {
            out.push_str(&input[cursor..line_end]);
            cursor = line_end;
        }
    }
    if !changed {
        return Cow::Borrowed(input);
    }
    out.push_str(&input[cursor..]);
    Cow::Owned(out)
}

fn redact_vendor_and_bearer(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let mut out: Option<String> = None;
    let mut last = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        // Bearer <token>
        if is_prefix_boundary(bytes, i)
            && bytes.len().saturating_sub(i) > 7
            && bytes[i..i + 7].eq_ignore_ascii_case(b"bearer ")
        {
            let mut val_start = i + 7;
            while val_start < bytes.len() && bytes[val_start] == b' ' {
                val_start += 1;
            }
            let mut val_end = val_start;
            while val_end < bytes.len() && is_token_char(bytes[val_end]) {
                val_end += 1;
            }
            let val = &input[val_start..val_end];
            if val.len() >= 20 && !looks_placeholder(val) {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[last..val_start]);
                buf.push_str("[REDACTED]");
                last = val_end;
                i = val_end;
                continue;
            }
        }

        // 扫描位置按字节推进，先匹配 ASCII 前缀，再切取字符串。
        if is_prefix_boundary(bytes, i) {
            let mut matched = None;
            for &(prefix, min_tail) in VENDOR_PREFIXES {
                if bytes[i..].starts_with(prefix.as_bytes()) {
                    let tail_start = i + prefix.len();
                    let mut end = tail_start;
                    while end < bytes.len() && is_token_char(bytes[end]) {
                        end += 1;
                    }
                    let tail = &input[tail_start..end];
                    if tail.len() >= min_tail && !looks_placeholder(tail) {
                        matched = Some((prefix, end));
                        break;
                    }
                }
            }
            if let Some((prefix, end)) = matched {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[last..i]);
                buf.push_str(prefix);
                buf.push_str("[REDACTED]");
                last = end;
                i = end;
                continue;
            }
        }

        i += 1;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&input[last..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

fn redact_env_assignments(input: &str) -> Cow<'_, str> {
    let mut changed = false;
    let mut out = String::with_capacity(input.len());
    for chunk in input.split_inclusive('\n') {
        let (line, nl) = match chunk.strip_suffix('\n') {
            Some(l) => (l, "\n"),
            None => (chunk, ""),
        };
        if let Some(redacted) = redact_env_line(line) {
            changed = true;
            out.push_str(&redacted);
        } else {
            out.push_str(line);
        }
        out.push_str(nl);
    }
    if changed {
        Cow::Owned(out)
    } else {
        Cow::Borrowed(input)
    }
}

fn redact_env_line(line: &str) -> Option<String> {
    let eq = line.find('=')?;
    let lhs = line[..eq].trim();
    let key = lhs.strip_prefix("export ").unwrap_or(lhs).trim();
    if key.is_empty()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let upper = key.to_ascii_uppercase();
    let sensitive_key = upper.contains("API_KEY")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
        || upper.contains("PASSWD")
        || upper.contains("PRIVATE_KEY")
        || upper.ends_with("_TOKEN")
        || upper == "TOKEN";
    if !sensitive_key {
        return None;
    }
    let rhs_raw = line[eq + 1..].trim();
    let unquoted = rhs_raw
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| rhs_raw.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(rhs_raw);
    if unquoted.len() < 16 || looks_placeholder(unquoted) {
        return None;
    }
    Some(format!("{}=[REDACTED]", &line[..eq]))
}

fn looks_placeholder(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    val.starts_with("${")
        || val.starts_with('<')
        || lower.contains("redacted")
        || lower.contains("placeholder")
        || lower.contains("example")
        || lower.contains("your_")
        || val.chars().all(|c| c == '*' || c == 'x' || c == 'X')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_vendor_tokens_bearer_pem_and_env() {
        let raw = "OPENAI_API_KEY=sk-proj-1234567890abcdefghij1234\n\
                   Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload\n\
                   token: ghp_abcdefghijklmnopqrstuvwxyz123456\n\
                   aws: AKIAIOSFODNN7REALKEY1\n\
                   DB_PASSWORD=super_secret_prod_password_999\n\
                   -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n";
        let out = redact_secrets(raw);
        assert!(!out.contains("1234567890abcdefghij1234"), "{out}");
        assert!(!out.contains("eyJhbGciOiJIUzI1NiIs"), "{out}");
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz123456"), "{out}");
        assert!(!out.contains("IOSFODNN7REALKEY1"), "{out}");
        assert!(!out.contains("super_secret_prod_password_999"), "{out}");
        assert!(!out.contains("MIIEowIBAAKCAQEA"), "{out}");
        assert!(out.contains("OPENAI_API_KEY=sk-proj-[REDACTED]"), "{out}");
        assert!(out.contains("Bearer [REDACTED]"), "{out}");
        assert!(out.contains("ghp_[REDACTED]"), "{out}");
        assert!(out.contains("AKIA[REDACTED]"), "{out}");
        assert!(out.contains("DB_PASSWORD=[REDACTED]"), "{out}");
        assert!(out.contains("[REDACTED_PRIVATE_KEY]"), "{out}");
    }

    #[test]
    fn leaves_normal_code_and_placeholders_untouched() {
        let raw = "fn main() { println!(\"hello\"); }\nOPENAI_API_KEY=${OPENAI_API_KEY}\n";
        let out = redact_secrets(raw);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, raw);
    }

    #[test]
    fn leaves_unicode_shell_output_untouched() {
        for raw in [
            "exit_code=0\n--- stdout ---\n测试一下 ✅\n",
            "exit_code=1\n--- stderr ---\nGet-ChildItem: 找不到路径 📁\n",
        ] {
            let out = redact_secrets(raw);
            assert!(matches!(out, Cow::Borrowed(_)));
            assert_eq!(out, raw);
        }
    }

    #[test]
    fn redacts_tokens_next_to_unicode() {
        let raw = "凭据：ghp_abcdefghijklmnopqrstuvwxyz123456已过期\n\
                   请求：Bearer 1234567890abcdefghijklmnop🚫\n";
        let out = redact_secrets(raw);
        assert_eq!(
            out,
            "凭据：ghp_[REDACTED]已过期\n请求：Bearer [REDACTED]🚫\n"
        );
    }
}
