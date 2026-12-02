//! Memory V3 运行策略：来自 `config.toml [memory]`。

use laji_core::{MemoryInjectionMode, MemorySection};

use crate::extract_config::FactExtractConfig;
use crate::write_gate::WriteGateConfig;

/// Loop / MemoryService 使用的完整记忆策略。
#[derive(Debug, Clone)]
pub struct MemoryPolicy {
    pub write_gate: WriteGateConfig,
    /// Run 终态 LLM 事实抽取（`[memory] extract_llm_*`）。
    pub fact_extract: FactExtractConfig,
    pub injection_mode: MemoryInjectionMode,
    pub verified_threshold: f32,
    pub pinned_max_entries: usize,
    pub recall_top_k: usize,
    pub recall_min_score: f32,
    pub tentative_max_entries: usize,
    pub extract_on_run_end: bool,
    pub consolidate_enabled: bool,
    pub consolidate_interval_hours: u32,
    pub consolidate_min_sessions: u32,
    /// 是否在 Run 终态把用户确认过的跨项目偏好归纳进全局记忆（`__global__`）。
    pub profile_enabled: bool,
    /// 归纳进全局记忆的条目上限。
    pub profile_max_entries: usize,
}

impl Default for MemoryPolicy {
    fn default() -> Self {
        Self::from_section(&MemorySection::default())
    }
}

impl MemoryPolicy {
    pub fn from_section(s: &MemorySection) -> Self {
        Self {
            write_gate: WriteGateConfig {
                allow_inferred: s.allow_inferred,
                auto_digest: s.auto_digest,
                extract_user_facts: s.extract_user_facts,
                verified_threshold: s.verified_threshold,
            },
            fact_extract: FactExtractConfig::from_section(s),
            injection_mode: s.injection_mode,
            verified_threshold: s.verified_threshold,
            pinned_max_entries: s.pinned_max_entries.max(1) as usize,
            recall_top_k: s.recall_top_k.max(1) as usize,
            recall_min_score: s.recall_min_score,
            tentative_max_entries: s.tentative_max_entries as usize,
            extract_on_run_end: s.extract_on_run_end,
            consolidate_enabled: s.consolidate_enabled,
            consolidate_interval_hours: s.consolidate_interval_hours.max(1),
            consolidate_min_sessions: s.consolidate_min_sessions.max(1),
            profile_enabled: s.profile_enabled,
            profile_max_entries: s.profile_max_entries.max(1) as usize,
        }
    }
}
