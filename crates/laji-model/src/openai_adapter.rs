//! OpenAI 兼容 HTTP 适配层：由 [`ModelConfig::adapter`] 驱动，Loop 与 runtime 不感知厂商细节。

use laji_core::{ModelAdapterCaps, ModelConfig};

/// 单次 chat/completions 请求的 OpenAI 兼容适配决策。
#[derive(Debug, Clone)]
pub struct OpenAiAdapter {
    caps: ModelAdapterCaps,
    model_id: String,
}

/// 未配置任何输出预算/上限时的兜底 `max_tokens`。省略该字段时 OpenAI 兼容网关会落到
/// 厂商默认（DeepSeek = 4096），长 tool_call JSON 会在字符串中间被硬截断 —— 表现为随机的
/// `write_file` 失败：`invalid arguments: EOF while parsing a string`（2026-10 已实测 4 次，
/// 截断点 5087/10314/18765/28793 列）。8192 = DeepSeek chat 的硬上限；更小的模型请用
/// `[model.profiles].max_output_tokens_cap` 显式压回。
const DEFAULT_MAX_OUTPUT_TOKENS: u32 = 8192;

impl OpenAiAdapter {
    pub fn from_config(config: &ModelConfig) -> Self {
        Self {
            caps: config.adapter.clone(),
            model_id: config.model_id.clone(),
        }
    }

    /// 写入请求体的 `max_tokens`；`None` = 不发送该字段。
    ///
    /// 最后一道是[内置上限表](crate::model_limits)的天花板：预算 / `max_output_tokens_cap`
    /// 配到超过模型真实上限时压回，否则厂商 400（不重试）会直接打掉整轮。表里查不到可信值
    /// 时保持原值，所以未收录的自建模型行为不变。
    pub fn request_max_tokens(&self, budget: u32) -> Option<u32> {
        let cap = self.caps.max_output_tokens_cap;
        let base = match (budget, cap) {
            (0, 0) => DEFAULT_MAX_OUTPUT_TOKENS,
            (0, c) => c,
            (b, 0) => b,
            (b, c) => b.min(c),
        };
        Some(match crate::model_limits::output_ceiling(&self.model_id) {
            Some(ceiling) => base.min(ceiling),
            None => base,
        })
    }

    /// true = SSE 正文增量暂存，流末再决定是 ToolCall 还是 TextDelta。
    pub fn defer_text_deltas(&self, has_tools: bool) -> bool {
        self.caps.promote_content_tool_calls && has_tools
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ModelAdapterCaps;

    #[test]
    fn request_max_tokens_honours_budget_and_cap() {
        let mut cfg = ModelConfig::direct("openai_compatible", "m", "");
        cfg.adapter = ModelAdapterCaps {
            max_output_tokens_cap: 2048,
            ..ModelAdapterCaps::standard()
        };
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert_eq!(adapter.request_max_tokens(4096), Some(2048));
        assert_eq!(adapter.request_max_tokens(512), Some(512));
        assert_eq!(adapter.request_max_tokens(0), Some(2048));

        cfg.adapter = ModelAdapterCaps::standard();
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert_eq!(adapter.request_max_tokens(512), Some(512));
        // 未配置预算时必须显式发送兜底值，否则厂商默认（DeepSeek 4096）会截断长 tool_call。
        assert_eq!(adapter.request_max_tokens(0), Some(8192));
    }

    #[test]
    fn builtin_table_clamps_budget_above_the_model_limit() {
        // deepseek-chat 的真实输出上限是 8192；配成 128000 会被厂商 400 拒绝。
        let mut cfg = ModelConfig::direct("openai_compatible", "deepseek-chat", "");
        cfg.adapter = ModelAdapterCaps::standard();
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert_eq!(adapter.request_max_tokens(128_000), Some(8192));
    }

    #[test]
    fn builtin_table_never_raises_a_small_budget() {
        let mut cfg = ModelConfig::direct("openai_compatible", "claude-sonnet-4-5", "");
        cfg.adapter = ModelAdapterCaps::standard();
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert_eq!(adapter.request_max_tokens(512), Some(512));
    }

    #[test]
    fn unknown_model_keeps_the_configured_budget() {
        let mut cfg = ModelConfig::direct("openai_compatible", "my-gateway/unknown-model-xyz", "");
        cfg.adapter = ModelAdapterCaps::standard();
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert_eq!(adapter.request_max_tokens(64_000), Some(64_000));
    }

    #[test]
    fn defer_text_only_when_promoting_with_tools() {
        let mut cfg = ModelConfig::direct("openai_compatible", "m", "");
        cfg.adapter = ModelAdapterCaps::ollama_openai();
        let adapter = OpenAiAdapter::from_config(&cfg);
        assert!(adapter.defer_text_deltas(true));
        assert!(!adapter.defer_text_deltas(false));
    }
}
