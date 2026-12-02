//! SSE 字节流的增量 UTF-8 解码。
//!
//! 背景：三个 provider 的 SSE 读循环（`anthropic.rs` / `openai.rs` / `cursor_cloud.rs`）
//! 曾在每个网络分块上单独 `String::from_utf8_lossy`。多字节字符（CJK 3 字节、
//! emoji 4 字节）被 TCP 分块从中间劈开时，两半各自变成 U+FFFD，界面上显示为
//! 乱码（实测一个 emoji 渲染成两个「◆」，见 model-interactions 51e8a447 的
//! `**��过后不再重试**`）。这里把不完整的尾部序列留到下一个分块，只解码已
//! 完整的部分。

/// 增量 UTF-8 解码器：跨分块携带不完整的尾部序列。
pub(crate) struct IncrementalUtf8 {
    tail: Vec<u8>,
}

impl IncrementalUtf8 {
    pub(crate) fn new() -> Self {
        Self { tail: Vec::new() }
    }

    /// 解码 `chunk` 中以完整 UTF-8 序列结尾的前缀，剩余不完整字节留待下一块。
    pub(crate) fn push(&mut self, chunk: &[u8]) -> String {
        self.tail.extend_from_slice(chunk);
        let split = complete_prefix_len(&self.tail);
        let out = String::from_utf8_lossy(&self.tail[..split]).into_owned();
        self.tail.drain(..split);
        out
    }

    /// 流结束时冲刷残尾。真正被截断的字节按 U+FFFD 处理（与 lossy 语义一致）。
    /// SSE 事件按换行终结，正常流不会带残尾；仅供测试与兜底使用。
    #[allow(dead_code)]
    pub(crate) fn finish(&mut self) -> String {
        let out = String::from_utf8_lossy(&self.tail).into_owned();
        self.tail.clear();
        out
    }
}

/// 返回 `bytes` 前缀中「以完整 UTF-8 序列结尾」的长度。
///
/// 最长序列 4 字节，因此最多回看 3 个字节就能定位末尾序列的首字节：
/// - 首字节所需的长度还没凑齐 → 序列不完整，从首字节处截断（尾部留给下一块）；
/// - 末尾连续 3 个 continuation 字节：要么是 4 字节序列且首字节在更早处（已完整），
///   要么本身就是损坏字节——两种情况都整块放行，交给 lossy 处理。
fn complete_prefix_len(bytes: &[u8]) -> usize {
    let n = bytes.len();
    if n == 0 {
        return 0;
    }
    let scan_start = n.saturating_sub(3);
    let mut i = n - 1;
    loop {
        let b = bytes[i];
        if b & 0xC0 == 0x80 {
            if i == scan_start {
                return n;
            }
            i -= 1;
            continue;
        }
        let need = if b >= 0xF0 {
            4
        } else if b >= 0xE0 {
            3
        } else if b >= 0xC0 {
            2
        } else {
            1
        };
        if n - i < need {
            return i;
        }
        return n;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decoded(parts: &[&[u8]]) -> String {
        let mut dec = IncrementalUtf8::new();
        let mut out = String::new();
        for p in parts {
            out.push_str(&dec.push(p));
        }
        out.push_str(&dec.finish());
        out
    }

    #[test]
    fn splits_multibyte_char_across_chunks_without_replacement() {
        // 🙂 = F0 9F 99 82（4 字节），从中间劈开
        let s = decoded(&[&[0xF0, 0x9F], &[0x99, 0x82]]);
        assert_eq!(s, "\u{1F642}");
        assert!(!s.contains('\u{FFFD}'));
    }

    #[test]
    fn splits_three_byte_cjk_across_chunks() {
        // 汉 = E6 B1 89
        let s = decoded(&[&[0xE6], &[0xB1, 0x89]]);
        assert_eq!(s, "汉");
    }

    #[test]
    fn splits_each_byte_of_cjk_across_chunks() {
        let s = decoded(&[&[0xE6], &[0xB1], &[0x89]]);
        assert_eq!(s, "汉");
    }

    #[test]
    fn ascii_passes_through_unsplit() {
        let s = decoded(&[b"| retry | 3 | ok |\n"]);
        assert_eq!(s, "| retry | 3 | ok |\n");
    }

    #[test]
    fn mixed_line_split_at_multibyte_boundary() {
        // "失败重试次数 ⏭ 过后" 全量按字节随机劈三块
        let full = "失败重试次数 ⏭ 过后不再重试";
        let bytes = full.as_bytes();
        let (a, rest) = bytes.split_at(7);
        let (b, c) = rest.split_at(5);
        let s = decoded(&[a, b, c]);
        assert_eq!(s, full);
        assert!(!s.contains('\u{FFFD}'));
    }

    #[test]
    fn truncated_tail_becomes_replacement_at_finish() {
        let mut dec = IncrementalUtf8::new();
        let out = dec.push(&[0xE6, 0xB1]);
        assert_eq!(out, "");
        let tail = dec.finish();
        assert_eq!(tail, "\u{FFFD}");
    }

    #[test]
    fn invalid_bytes_still_lossy() {
        let s = decoded(&[&[0xFF, b'a'], &[b'b']]);
        assert!(s.contains('\u{FFFD}'));
        assert!(s.ends_with("ab"));
    }
}
