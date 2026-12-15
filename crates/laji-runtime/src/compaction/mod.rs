//! 对话压缩（L4）：[`CompactionPipeline`] 编排 prune → stale-read → cache-aware 摘要。

mod async_compact;
mod caveman;
mod extractive;
mod lock;
mod media_strip;
mod milestone;
mod overflow;
mod pipeline;
mod pruner;
mod snip;
mod stale_read;
mod summary_validate;
mod tool_guard;

use laji_context::{
    compaction_decision, history_layer_tokens, measure, surface_revision, tool_schema_fingerprint,
    CompactionDecision, CompactionReason, CompactionThresholds, ProviderBaseline, TokenMeterInput,
};
use laji_core::{ChatMessage, ContextSection, ModelClient, ModelConfig, ToolDefinition};

pub use async_compact::AsyncCompactRegistry;
pub use lock::CompactionLock;
pub use milestone::MilestoneCompactState;
pub use overflow::is_context_overflow_error_message;
pub(crate) use pipeline::{fold_anchor_id, folded_span_tokens};
pub use pipeline::{head_tail, prepare_continuation_history, CompactionPipeline, PreCompactReport};
pub(crate) use pipeline::prepare_history;
pub use pruner::PrunedToolRecord;
pub(crate) use pruner::{content_hash, prune_tool_results};
pub use snip::{dedupe_repeated_readonly_calls, snip_zombie_readonly_chains};

pub use laji_context::CHARS_PER_TOKEN;

/// 摘要消息的固定前缀；客户端与后续压缩据此识别。
///
/// 字面量定义在 `laji_core::prompt_markers`（合成 user 消息标记的单一来源，记忆抽取侧
/// 也要用同一组）；这里 re-export 保持既有调用点（`super::SUMMARY_MARKER`）不变。
pub use laji_core::prompt_markers::SUMMARY_MARKER;

/// 压缩参数；来源 `config.toml [context]`。
#[derive(Debug, Clone)]
pub struct CompactionConfig {
    pub compact_at_tokens: u32,
    pub compact_at_messages: usize,
    pub keep_recent_turns: usize,
    pub tool_output_max_chars: usize,
    pub summary_max_tokens: u32,
    pub compact_pressure_ratio: f32,
    pub prune_before_compact: bool,
    pub prune_tool_result_chars: usize,
    pub collapse_stale_reads: bool,
    /// API context overflow 时允许压到 `keep_recent_turns=1`。
    pub compact_overflow_aggressive: bool,
    pub caveman_enabled: bool,
    pub async_compact_enabled: bool,
    /// 超长 tool result 先 extractive 选行（保 path/符号），再 head/tail prune。
    pub extractive_tool_output_enabled: bool,
    /// extractive 触发阈值（字符）；0 = 2 × prune_tool_result_chars。
    pub extractive_tool_output_trigger_chars: usize,
    /// 写/shell 成功后下一 query 尝试 LLM 摘要（须存在可压缩 plan）。
    pub compact_on_milestone: bool,
    /// LLM 摘要后校验 path 覆盖并附加 recovery 块。
    pub summary_validate_paths: bool,
    /// 为 false 时 LLM 摘要请求不带 agent tool schema。
    pub send_tool_schemas: bool,
    /// 图片降级 T1 档：长边缩到此值以内；0 = 跳过降采样。
    pub media_downsample_max_edge: u32,
    pub media_downsample_jpeg_quality: u8,
}

/// 压缩执行结果：同步完成 / 仅 pre 阶段（async 摘要 pending）/ 无操作。
#[derive(Debug, Clone)]
pub enum CompactResult {
    None,
    PreOnly(PreCompactReport),
    Done(CompactionOutcome),
}

impl CompactionConfig {
    pub fn from_section(s: &ContextSection) -> Self {
        let tool_chars = s.compact_tool_output_chars as usize;
        Self {
            compact_at_tokens: s.compact_at_tokens,
            compact_at_messages: s.compact_at_messages as usize,
            keep_recent_turns: s.compact_keep_recent_turns.max(1) as usize,
            tool_output_max_chars: tool_chars,
            summary_max_tokens: s.history_summary_tokens,
            compact_pressure_ratio: s.compact_pressure_ratio,
            prune_before_compact: s.prune_before_compact,
            prune_tool_result_chars: if s.prune_tool_result_chars > 0 {
                s.prune_tool_result_chars as usize
            } else {
                tool_chars
            },
            collapse_stale_reads: s.collapse_stale_reads,
            compact_overflow_aggressive: s.compact_overflow_aggressive,
            caveman_enabled: s.caveman_enabled,
            async_compact_enabled: s.async_compact_enabled,
            extractive_tool_output_enabled: s.extractive_tool_output_enabled,
            extractive_tool_output_trigger_chars: if s.extractive_tool_output_trigger_chars > 0 {
                s.extractive_tool_output_trigger_chars as usize
            } else {
                tool_chars.saturating_mul(2)
            },
            compact_on_milestone: s.compact_on_milestone,
            summary_validate_paths: s.summary_validate_paths,
            send_tool_schemas: s.compact_send_tool_schemas,
            media_downsample_max_edge: s.media.downsample_max_edge,
            media_downsample_jpeg_quality: s.media.downsample_jpeg_quality,
        }
    }

    pub fn effective_keep_recent(&self, force_overflow: bool) -> usize {
        if force_overflow && self.compact_overflow_aggressive {
            1
        } else {
            self.keep_recent_turns
        }
    }

    fn measure_reading(
        &self,
        messages: &[ChatMessage],
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        tools: &[ToolDefinition],
    ) -> laji_context::TokenMeterReading {
        let baseline = if last_input_tokens > 0 {
            Some(ProviderBaseline {
                input_tokens: last_input_tokens,
                message_count: last_meter_message_count,
                surface_revision: last_surface_revision,
            })
        } else {
            None
        };
        let tool_fp = tool_schema_fingerprint(tools);
        measure(&TokenMeterInput {
            messages,
            provider_baseline: baseline,
            surface_revision: surface_revision(messages, tool_fp),
        })
    }

    pub fn enabled(&self) -> bool {
        self.compact_at_tokens > 0
            || self.compact_at_messages > 0
            || self.compact_pressure_ratio > 0.0
    }

    fn thresholds(&self) -> CompactionThresholds {
        CompactionThresholds {
            enabled: self.enabled(),
            compact_at_tokens: self.compact_at_tokens,
            compact_at_messages: self.compact_at_messages,
            compact_pressure_ratio: self.compact_pressure_ratio,
        }
    }

    /// 续轮 pre-query：常规阈值 **或** history 层超 `history_threshold` 且可压缩。
    pub fn should_pre_query_compact(
        &self,
        messages: &[ChatMessage],
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        max_context_tokens: u32,
        force_overflow: bool,
        history_threshold: u32,
        turns: u32,
        tools: &[ToolDefinition],
    ) -> bool {
        if turns == 0 {
            return false;
        }
        if self.should_compact(
            messages,
            last_input_tokens,
            last_meter_message_count,
            last_surface_revision,
            max_context_tokens,
            force_overflow,
            tools,
        ) {
            return true;
        }
        if history_threshold == 0 || !self.enabled() {
            return false;
        }
        if history_layer_tokens(messages) <= history_threshold {
            return false;
        }
        stale_read::plan::plan(messages, self.keep_recent_turns).is_some()
    }

    /// 基于 TokenMeter 判断是否应压缩。
    pub fn should_compact(
        &self,
        messages: &[ChatMessage],
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        max_context_tokens: u32,
        force_overflow: bool,
        tools: &[ToolDefinition],
    ) -> bool {
        let reading = self.measure_reading(
            messages,
            last_input_tokens,
            last_meter_message_count,
            last_surface_revision,
            tools,
        );
        let keep = self.effective_keep_recent(force_overflow);
        let can_compact = stale_read::plan::plan(messages, keep).is_some();
        matches!(
            compaction_decision(
                &reading,
                &self.thresholds(),
                messages.len(),
                max_context_tokens,
                force_overflow,
                can_compact,
            ),
            CompactionDecision::Compact { .. }
        )
    }

    pub fn compaction_reason(
        &self,
        messages: &[ChatMessage],
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        max_context_tokens: u32,
        force_overflow: bool,
        tools: &[ToolDefinition],
    ) -> Option<CompactionReason> {
        let reading = self.measure_reading(
            messages,
            last_input_tokens,
            last_meter_message_count,
            last_surface_revision,
            tools,
        );
        let keep = self.effective_keep_recent(force_overflow);
        let can_compact = stale_read::plan::plan(messages, keep).is_some();
        match compaction_decision(
            &reading,
            &self.thresholds(),
            messages.len(),
            max_context_tokens,
            force_overflow,
            can_compact,
        ) {
            CompactionDecision::Compact { reason, .. } => Some(reason),
            CompactionDecision::Skip => None,
        }
    }
}

impl Default for CompactionConfig {
    fn default() -> Self {
        Self::from_section(&ContextSection::default())
    }
}

/// 一次压缩的可恢复归档快照（写入 `compaction_archives` 表）。
#[derive(Debug, Clone)]
pub struct CompactionArchiveSnapshot {
    pub messages_before_json: String,
    pub replaced_middle_json: String,
    pub summary_text: String,
}

/// 一次压缩的结果；用于 `ContextCompacted` 事件。
#[derive(Debug, Clone)]
pub struct CompactionOutcome {
    pub before_tokens: u32,
    pub after_tokens: u32,
    pub messages_before: u32,
    pub messages_after: u32,
    pub summarized_by_model: bool,
    pub usage: Option<laji_core::TokenUsage>,
    pub pruned_chars: u32,
    pub collapsed_reads: u32,
    /// 图片降级：剥离 / 降采样 / 可回看路径。
    pub stripped_images: u32,
    pub downsampled_images: u32,
    pub omitted_image_paths: Vec<String>,
    pub cache_aware_summary: bool,
    pub compaction_id: String,
    pub pruned_tools: Vec<PrunedToolRecord>,
    pub archive: Option<CompactionArchiveSnapshot>,
}

/// 就地压缩；无可压缩内容返回 `None`。
pub async fn compact(
    cfg: &CompactionConfig,
    model: &dyn ModelClient,
    model_cfg: &ModelConfig,
    tools: &[ToolDefinition],
    messages: &mut Vec<ChatMessage>,
    force_overflow: bool,
) -> Option<CompactionOutcome> {
    CompactionPipeline::new(cfg)
        .compact(model, model_cfg, tools, messages, force_overflow)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolCallRecord;

    fn cfg() -> CompactionConfig {
        CompactionConfig {
            compact_at_tokens: 1000,
            compact_at_messages: 0,
            keep_recent_turns: 2,
            tool_output_max_chars: 100,
            summary_max_tokens: 500,
            compact_pressure_ratio: 0.0,
            prune_before_compact: true,
            prune_tool_result_chars: 100,
            collapse_stale_reads: true,
            compact_overflow_aggressive: true,
            caveman_enabled: false,
            async_compact_enabled: false,
            extractive_tool_output_enabled: true,
            extractive_tool_output_trigger_chars: 200,
            compact_on_milestone: true,
            summary_validate_paths: true,
            send_tool_schemas: false,
            media_downsample_max_edge: 1024,
            media_downsample_jpeg_quality: 85,
        }
    }

    fn conversation(turns: usize) -> Vec<ChatMessage> {
        use laji_core::ToolCallRecord;
        let mut m = vec![ChatMessage::system("SYS"), ChatMessage::user("fix the bug")];
        for i in 0..turns {
            m.push(ChatMessage::assistant_with_tools(
                format!("thinking {i}"),
                vec![ToolCallRecord {
                    id: format!("c{i}"),
                    name: "builtin:grep".into(),
                    arguments_json: format!("{{\"path\":\"f{i}.rs\"}}"),
                }],
            ));
            m.push(ChatMessage::tool_result(format!("c{i}"), "x".repeat(2000)));
        }
        m
    }

    #[test]
    fn default_keep_recent_turns_is_six() {
        // 图片开始计入预算后压缩会更早触发，保留窗口相应放宽到 6 轮。
        assert_eq!(CompactionConfig::default().keep_recent_turns, 6);
    }

    #[test]
    fn trigger_uses_pressure_ratio_and_overflow() {
        let c = CompactionConfig {
            compact_pressure_ratio: 0.5,
            compact_at_tokens: 0,
            ..cfg()
        };
        let msgs = conversation(3);
        assert!(c.should_compact(&msgs, 0, 0, 0, 1000, false, &[]));
        assert!(c.should_compact(&msgs, 0, 0, 0, 0, true, &[]));
    }

    #[test]
    fn pre_query_compact_triggers_on_history_layer() {
        let c = cfg();
        let msgs = conversation(4);
        assert!(
            !c.should_pre_query_compact(&msgs, 0, 0, 0, 100_000, false, 500, 0, &[]),
            "turn 0 never pre-query compact"
        );
        assert!(
            c.should_pre_query_compact(&msgs, 0, 0, 0, 100_000, false, 500, 2, &[]),
            "history layer should exceed 500 after several tool turns"
        );
    }

    #[test]
    fn reasoning_content_counts_toward_the_threshold() {
        // 同一 history，只差 assistant 的推理正文。thinking 模式下 `reasoning_content`
        // 必须回传网关，因此属于真实发送量——判据看不见它，阈值就会系统性偏松。
        let mut msgs = vec![ChatMessage::system("sys"), ChatMessage::user("task")];
        for i in 0..3 {
            msgs.push(
                ChatMessage::assistant_with_tools(
                    format!("step {i}"),
                    vec![ToolCallRecord {
                        id: format!("c{i}"),
                        name: "builtin:read_file".into(),
                        arguments_json: "{\"path\":\"a.rs\"}".into(),
                    }],
                )
                .with_reasoning("t".repeat(4_000)),
            );
            msgs.push(ChatMessage::tool_result(format!("c{i}"), "ok"));
        }
        let c = CompactionConfig {
            compact_at_tokens: 1_500,
            compact_at_messages: 0,
            compact_pressure_ratio: 0.0,
            ..CompactionConfig::default()
        };
        assert!(
            c.should_compact(&msgs, 0, 0, 0, 0, false, &[]),
            "3 × 4K 字符推理应越过 1500 token 的绝对线"
        );
        let bare: Vec<ChatMessage> = msgs
            .iter()
            .map(|m| {
                let mut m = m.clone();
                m.reasoning_content = None;
                m
            })
            .collect();
        assert!(
            !c.should_compact(&bare, 0, 0, 0, 0, false, &[]),
            "去掉推理正文后同一 history 不应触发"
        );
    }

    #[test]
    fn pre_compact_skips_tools_when_tool_compress_disabled() {
        let c = cfg();
        let pipeline = CompactionPipeline::new(&c);
        let mut msgs = conversation(3);
        let without = pipeline.pre_compact(&mut msgs, false);
        assert_eq!(without.extractive_chars, 0);
        assert_eq!(without.pruned_chars, 0);

        let mut msgs2 = conversation(3);
        let with = pipeline.pre_compact(&mut msgs2, true);
        assert!(
            with.extractive_chars > 0 || with.pruned_chars > 0,
            "tool_compress=true should prune or extractive old tool results"
        );
    }

    #[test]
    fn pre_compact_keeps_covered_reads_intact_without_tool_compression() {
        let config = CompactionConfig {
            keep_recent_turns: 1,
            ..cfg()
        };
        let pipeline = CompactionPipeline::new(&config);
        let mut messages = vec![ChatMessage::system("system"), ChatMessage::user("task")];
        for (id, output) in [("old", "10|old"), ("new", "10|new")] {
            messages.push(ChatMessage::assistant_with_tools(
                "read",
                vec![ToolCallRecord {
                    id: id.into(),
                    name: "builtin:read_file".into(),
                    arguments_json: r#"{"path":"a.rs","offset":10}"#.into(),
                }],
            ));
            messages.push(ChatMessage::tool_result(id, output));
        }

        assert_eq!(pipeline.pre_compact(&mut messages, false).collapsed_reads, 0);
        assert_eq!(messages[3].content, "10|old");
        assert_eq!(pipeline.pre_compact(&mut messages, true).collapsed_reads, 1);
        assert!(messages[3].content.contains("call_id=new"));
    }
}
