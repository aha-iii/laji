//! 工具向 Loop 登记 Vision 附件；须在 `CURRENT_RUN` scope 内调用。

use laji_core::{current_run, MediaLimits, ToolMediaOutcome};

pub fn model_supports_vision() -> bool {
    current_run().is_some_and(|c| c.supports_vision())
}

pub fn media_limits() -> MediaLimits {
    current_run().map(|c| c.media_limits).unwrap_or_default()
}

pub fn record_tool_media(outcome: ToolMediaOutcome) {
    if let Some(ctx) = current_run() {
        if !ctx.record_tool_media(outcome) {
            tracing::warn!("record_tool_media: pending queue unavailable");
        }
    }
}

/// 从 PNG 头部读宽高（IHDR）；非 PNG 返回 None。
pub fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}
