//! 文本裁剪的**唯一实现**（[`laji_core::text`] 的 re-export）。
//!
//! 实现已下沉到 `laji-core`——因为 `laji-store`（写侧裁剪决策摘要）等 crate 也需要它，
//! 而它们不依赖 `laji-context`。此处仅保留 re-export，**不得**再放第二份实现。
//! 详见 [`laji_core::text`] 的模块文档（含 5 份私有副本的历史与事故）。

pub use laji_core::text::{clip_chars, truncate_chars};
