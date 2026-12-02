//! 只读工具的服务端硬顶：模型可传更大 `max_results` / `limit`，此处强制截断，避免单次 tool 输出撑爆流式通道。

pub use laji_core::HARD_CAP_READ_LINES;

/// grep / glob 的 `max_results` 硬顶（模型默认通常更小）。
pub const HARD_CAP_MAX_RESULTS: u32 = 200;

/// ripgrep 默认排除的目录 glob（与 [`crate::walk::ALWAYS_SKIP`] 对齐，rg 不经过 walker）。
pub const RG_SKIP_GLOBS: &[&str] = &[
    "!**/node_modules/**",
    "!**/target/**",
    "!**/dist/**",
    "!**/build/**",
    "!**/.git/**",
    "!**/vendor/**",
];

/// 将模型请求的 `max_results` 解析为 `[1, HARD_CAP_MAX_RESULTS]`。
pub fn clamp_max_results(raw: Option<u32>, default: u32) -> usize {
    raw.unwrap_or(default).max(1).min(HARD_CAP_MAX_RESULTS) as usize
}

/// 将模型请求的 read `limit` 解析为 `[1, HARD_CAP_READ_LINES]`。
pub fn clamp_read_limit(raw: Option<u32>, default: u32) -> usize {
    raw.unwrap_or(default).max(1).min(HARD_CAP_READ_LINES) as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_results_capped_at_hard_limit() {
        assert_eq!(
            clamp_max_results(Some(999_999), 50),
            HARD_CAP_MAX_RESULTS as usize
        );
        assert_eq!(clamp_max_results(None, 50), 50);
    }

    #[test]
    fn read_limit_capped_at_hard_limit() {
        assert_eq!(
            clamp_read_limit(Some(10_000), 200),
            HARD_CAP_READ_LINES as usize
        );
    }
}
