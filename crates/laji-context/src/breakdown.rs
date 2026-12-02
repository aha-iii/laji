//! ContextBreakdown：可观测性领域模型（UI / audit / eval 共用）。

use crate::meter::TokenMeterReading;

/// 单轮或压缩后的上下文分解；对应 gRPC `ContextBreakdown` 事件。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ContextBreakdown {
    pub request_pressure_tokens: u32,
    pub static_prefix_tokens: u32,
    pub dynamic_context_tokens: u32,
    pub history_tokens: u32,
    pub max_context_tokens: u32,
    pub pressure_ratio: f32,
    pub estimated_from_provider: bool,
    /// 最近 pipeline 动作，如 `pruned:c1`、`collapsed:src/foo.rs`。
    pub recent_actions: Vec<String>,
}

impl ContextBreakdown {
    pub fn from_reading(
        reading: &TokenMeterReading,
        max_context_tokens: u32,
        recent_actions: Vec<String>,
    ) -> Self {
        let pressure_ratio = if max_context_tokens > 0 {
            reading.request_pressure_tokens as f32 / max_context_tokens as f32
        } else {
            0.0
        };
        Self {
            request_pressure_tokens: reading.request_pressure_tokens,
            static_prefix_tokens: reading.static_prefix_tokens,
            dynamic_context_tokens: reading.dynamic_context_tokens,
            history_tokens: reading.history_tokens,
            max_context_tokens,
            pressure_ratio,
            estimated_from_provider: reading.estimated_from_provider,
            recent_actions,
        }
    }
}
