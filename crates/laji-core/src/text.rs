//! 文本裁剪的**唯一实现**（全仓共用）。
//!
//! 放在 `laji-core` 而不是某个业务 crate，是因为**每个**组装上下文的 crate 都需要它。
//! 分散实现的代价已经出现过：本仓库曾同时存在 **5 份私有 `truncate_chars`**
//! （`laji-context` 的 `lib.rs` / `experts.rs` / `explicit_refs.rs` /
//! `plugin_layers.rs` / `slim_tools.rs`），它们有三种口径：
//!
//! | 调用方 | 判定 | 切点 | 实际口径 |
//! |---|---|---|---|
//! | `lib.rs` | `s.len()` | `cap - marker.len()` 字节 | 字节 |
//! | `experts.rs` / `plugin_layers.rs` | `s.len()` 回退 | 字节 | 字节 |
//! | `slim_tools.rs` | `s.len()` | `chars().take(max)` | **混合（判定字节、切取字符）** |
//! | `explicit_refs.rs` | `chars().count()` | `cap - suffix.len()` 字符 | **混合（扣减字节、切取字符）** |
//!
//! 后果：**中文 1 字 = 3 字节，中文场景实际预算只有设计值的约 1/3**；
//! 而混合口径会在 `s.len() > max` 但 `chars().count() <= max` 时「截了个寂寞」——
//! 判定为超限、实际返回全文，预算静默失效。
//!
//! 更严重的是一次线上事故：`orchestrator.rs` 用字节切片 `&text[..1973]` 命中汉字
//! 中间（UTF-8 续字节），直接 panic，掀掉 tokio 任务、不写终态，120s 后被看门狗
//! 误报成 `run_stalled`（2026-10-05，会话 94766bf8）。
//!
//! ## 约定
//!
//! - **单位一律是 Unicode 字符**（`str::chars().count()`），不是字节。
//! - 用 `chars().take()` 裁剪，**天然落在字符边界**，不可能 panic。
//! - 返回值的字符数**严格 ≤ `max_chars`**（标记也计入预算）。

/// 按**字符**裁剪到 `max_chars`，末尾追加 `marker`。
///
/// 保证：`result.chars().count() <= max_chars`；未超限时原样返回。
/// `marker` 自身长于预算时只保留标记的字符前缀（宁可丢标记，不可破预算）。
pub fn truncate_chars(s: &str, max_chars: usize, marker: &str) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let marker_len = marker.chars().count();
    if marker_len >= max_chars {
        return marker.chars().take(max_chars).collect();
    }
    let keep = max_chars - marker_len;
    let mut out: String = s.chars().take(keep).collect();
    out.push_str(marker);
    out
}

/// 不带省略标记的裁剪（等价于 `truncate_chars(s, max_chars, "")`）。
pub fn clip_chars(s: &str, max_chars: usize) -> String {
    truncate_chars(s, max_chars, "")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_short_text_untouched() {
        assert_eq!(truncate_chars("hello", 10, "…"), "hello");
        assert_eq!(truncate_chars("你好", 10, "…"), "你好");
    }

    #[test]
    fn budget_is_counted_in_chars_not_bytes() {
        // 9 个汉字 = 27 字节，但只有 9 字符 → 预算 10 字符时不该被裁。
        let s = "一二三四五六七八九";
        assert_eq!(s.len(), 27);
        assert_eq!(truncate_chars(s, 10, "…"), s);
    }

    #[test]
    fn result_never_exceeds_budget_in_chars() {
        let s = "中文内容反复出现".repeat(50);
        for max in 1..=80usize {
            let out = truncate_chars(&s, max, "… (truncated)");
            assert!(
                out.chars().count() <= max,
                "max={max} got {} chars",
                out.chars().count()
            );
        }
    }

    #[test]
    fn never_panics_on_any_budget() {
        let s = "结论：PRD 全文已写好（含 8 家横向对比表 + 分级需求池）。";
        for max in 0..=(s.len() * 2) {
            let _ = truncate_chars(s, max, "\n… (task state truncated)");
        }
    }

    #[test]
    fn marker_longer_than_budget_falls_back_to_prefix() {
        let out = truncate_chars("abcdef", 3, "…………");
        assert_eq!(out.chars().count(), 3);
        assert_eq!(out, "………");
    }

    #[test]
    fn clip_chars_matches_empty_marker() {
        assert_eq!(clip_chars("一二三四五", 3), "一二三");
    }
}
