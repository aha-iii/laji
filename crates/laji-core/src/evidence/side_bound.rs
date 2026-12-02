//! Side 通道 spill / inline 预算（来自 `[context]`）。

use crate::ContextSection;

/// Side 工具输出 spill 与进模型 inline 上限（字节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SideSpillLimits {
    /// 超过此字节数则全文落盘，上下文只留短引用。
    pub spill_threshold_bytes: usize,
    /// spill 引用中的预览长度（字节）。
    pub preview_bytes: usize,
    /// 未 spill 时进入模型的最大 inline 长度（字节）。
    pub inline_max_bytes: usize,
}

pub const DEFAULT_SIDE_SPILL_THRESHOLD_BYTES: usize = 32 * 1024;
pub const DEFAULT_SIDE_SPILL_PREVIEW_BYTES: usize = 2 * 1024;
pub const DEFAULT_SIDE_INLINE_MAX_BYTES: usize = 32 * 1024;

impl SideSpillLimits {
    pub fn from_context(section: &ContextSection) -> Self {
        Self {
            spill_threshold_bytes: resolve_u32(
                section.side_spill_threshold_bytes,
                DEFAULT_SIDE_SPILL_THRESHOLD_BYTES,
            ),
            preview_bytes: resolve_u32(
                section.side_spill_preview_bytes,
                DEFAULT_SIDE_SPILL_PREVIEW_BYTES,
            ),
            inline_max_bytes: resolve_u32(
                section.side_inline_max_bytes,
                DEFAULT_SIDE_INLINE_MAX_BYTES,
            ),
        }
    }

    pub fn defaults() -> Self {
        Self::from_context(&ContextSection::default())
    }
}

fn resolve_u32(raw: u32, default: usize) -> usize {
    if raw == 0 {
        default
    } else {
        raw as usize
    }
}
