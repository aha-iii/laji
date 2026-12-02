//! Run 终态 LLM 事实抽取的配置（`config.toml [memory] extract_llm_*`）。
//!
//! 放在 `laji-memory` 而不是 `laji-runtime`：它是 [`MemoryPolicy`](crate::MemoryPolicy) 的一部分，
//! Loop 侧只能从 policy 拿配置，不能自己再解析一遍 `[memory]`。

use laji_core::MemorySection;

/// `MemorySection::extract_llm_*` 的运行时快照。
#[derive(Debug, Clone, PartialEq)]
pub struct FactExtractConfig {
    /// 总开关。关掉 = 退回规则式触发词表。
    pub enabled: bool,
    /// 至少这么多条用户消息才值得叫一次模型。
    pub min_user_messages: usize,
    /// prompt 里对话部分的字符上限（保尾部：结论通常在后面）。
    pub max_input_chars: usize,
    /// 单次模型调用超时。
    pub timeout_secs: u64,
    /// 单次最多采纳几条。
    pub max_facts: usize,
    /// 置信度下限，低于此值直接丢。
    pub min_confidence: f32,
    /// 用的模型名（只用于审计记录）。
    pub model: String,
}

impl Default for FactExtractConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_user_messages: 2,
            max_input_chars: 8_000,
            timeout_secs: 30,
            max_facts: 5,
            min_confidence: 0.55,
            model: String::new(),
        }
    }
}

impl FactExtractConfig {
    pub fn from_section(section: &MemorySection) -> Self {
        Self {
            enabled: section.extract_llm_enabled,
            min_user_messages: (section.extract_llm_min_user_messages as usize).max(1),
            max_input_chars: section.extract_llm_max_input_chars.max(1),
            timeout_secs: section.extract_llm_timeout_secs.max(1),
            max_facts: (section.extract_llm_max_facts as usize).max(1),
            min_confidence: section.extract_llm_min_confidence.clamp(0.0, 1.0),
            model: section.extract_llm_model.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_roundtrip_matches_defaults() {
        let section = MemorySection::default();
        let config = FactExtractConfig::from_section(&section);
        assert_eq!(config, FactExtractConfig::default());
        assert!(config.enabled, "开箱应默认开，否则又变回「没有记忆」");
    }

    #[test]
    fn zero_values_are_clamped_to_sane_minimums() {
        let section = MemorySection {
            extract_llm_min_user_messages: 0,
            extract_llm_max_input_chars: 0,
            extract_llm_timeout_secs: 0,
            extract_llm_max_facts: 0,
            extract_llm_min_confidence: 5.0,
            ..MemorySection::default()
        };
        let config = FactExtractConfig::from_section(&section);
        assert!(config.min_user_messages >= 1);
        assert!(config.max_input_chars >= 1);
        assert!(config.timeout_secs >= 1);
        assert!(config.max_facts >= 1);
        assert_eq!(config.min_confidence, 1.0);
    }
}
