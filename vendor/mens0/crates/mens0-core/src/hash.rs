//! 稳定内容哈希：条目向量缓存的失效键。
//!
//! 不用 `DefaultHasher`：它未承诺跨版本/跨进程稳定，rustc 升级或换进程会让整表缓存
//! 静默失效——正确性无损，但「零网关调用」退化成「全量重算」。FNV-1a 是固定算法。

/// FNV-1a 64 位；输出 16 位十六进制，便于入库与日志比对。
pub fn content_hash(text: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_text_is_stable() {
        assert_eq!(content_hash(""), "cbf29ce484222325");
    }

    #[test]
    fn one_character_change_changes_hash() {
        assert_ne!(
            content_hash("跑测试要用 WSL"),
            content_hash("跑测试要用 wsl")
        );
    }

    #[test]
    fn hash_is_width_fixed_hex() {
        assert_eq!(content_hash("任意中文内容").len(), 16);
    }
}
