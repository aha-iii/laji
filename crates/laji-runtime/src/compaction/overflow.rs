//! 模型/API context 超长错误识别（Loop 强制压缩路径）。

/// 模型/API 返回 context 超长时，Loop 应无视压力阈值强制压缩。
pub fn is_context_overflow_error_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if lower.contains("http 413") {
        return true;
    }
    if lower.contains("http 400") && context_limit_in_body(&lower) {
        return true;
    }
    context_limit_in_body(&lower)
}

fn context_limit_in_body(lower: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "maximum context length",
        "context length exceeded",
        "context_length_exceeded",
        "context window",
        "too many tokens",
        "token limit",
        "max_tokens",
        "prompt is too long",
        "request too large",
        "input tokens exceed",
        "exceeds the context",
    ];
    NEEDLES.iter().any(|n| lower.contains(n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_context_overflow_errors() {
        assert!(is_context_overflow_error_message(
            "http 413: request entity too large"
        ));
        assert!(is_context_overflow_error_message(
            "http 400: maximum context length is 128000 tokens"
        ));
        assert!(!is_context_overflow_error_message("http 401: unauthorized"));
    }
}
