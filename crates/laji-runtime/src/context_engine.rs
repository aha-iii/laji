//! Loop 与 Context Plane 的接线：Retrieval Plane、TokenMeter、对话压缩（L4）。

use std::path::Path;

use laji_context::{
    surface_revision, tool_schema_fingerprint, ContextBreakdown, ContextBudget, ContextHints,
    ContextSources, ProviderBaseline, TokenMeterReading,
};
use laji_core::{
    ChatMessage, ChatSurfaceSection, ContextInjectionMode, ContextSection, IntentRoutingSection,
    MediaSection, ModelClient, ModelConfig, PreQueryToolCompress, SideSpillLimits, ToolDefinition,
    VisionFallbackSection,
};
use laji_rag::RagPipeline;

use crate::compaction::{
    fold_anchor_id, folded_span_tokens, AsyncCompactRegistry, CompactResult, CompactionConfig,
    CompactionLock, CompactionOutcome, CompactionPipeline, PreCompactReport,
};

use crate::context_pipeline::ContextPipeline;

/// 由 daemon 构造并放进 `RunDeps`；`Clone` 共享同一 `RagPipeline` 与 pipeline。
#[derive(Clone)]
pub struct ContextEngine {
    pipeline: ContextPipeline,
    pub compaction: CompactionConfig,
    pub personalized_repo_map: bool,
    pub envelope_dynamic_as_first_user: bool,
    pub projector_authoritative: bool,
    pub session_memory_max_sessions: u32,
    pub session_memory_auto_remember: bool,
    pub session_memory_tokens: u32,
    pub query_refine_clarify: bool,
    pub injection_mode: ContextInjectionMode,
    pub pre_turn_snip: bool,
    pub skip_unchanged_dynamic: bool,
    pub slim_tool_schema: bool,
    pub prompt_phase_split: bool,
    pub text_only_after_terminal_tool: bool,
    pub compact_send_tool_schemas: bool,
    pub pre_query_maintenance: bool,
    pub pre_query_tool_compress: PreQueryToolCompress,
    pub pre_query_compact_history_tokens: u32,
    pub chat_surface: ChatSurfaceSection,
    pub intent_routing: IntentRoutingSection,
    pub media: MediaSection,
    pub vision_fallback: VisionFallbackSection,
    pub side_spill_limits: SideSpillLimits,
    pub confirm_before_edit: bool,
    /// 上下文三闸（推 / 拉 / 清）。由 `RunExecutor::deps` 在装配时注入；
    /// `Default` / `new` 给的是**空注册表**（此时压缩退回内置 prune 逻辑）。
    pub gates: std::sync::Arc<laji_core::GateRegistry>,
    /// `[context.gates]` 原始配置。
    ///
    /// 与 [`Self::gates`] 的分工：`gates` 是**已按配置装配好的闸注册表**（谁被停用已体现为
    /// 迭代结果），本字段是**配置本身**——Loop 需要读它来决定与闸无关的注入时机，
    /// 例如「清闸是否每轮执行」「recitation 贴末尾还是留在 `[Context]` 段」。
    /// 两者不能合并：注册表只回答「哪道闸在跑」，回答不了「什么时候跑」。
    pub gate_config: laji_core::GatesSection,
    compaction_lock: CompactionLock,
    async_compact: AsyncCompactRegistry,
    /// 已知「折叠不划算」的锚点 → 当时的折叠段规模（token）。
    ///
    /// 拒绝一次必须记住，否则同一段下一轮会被重新摘要一遍（一次调用要吞下十几万字符的
    /// transcript），比不压更贵。锚点内容变了（新提问、折叠区真的变了）或段长大到
    /// [`Self::FOLD_RETRY_GROWTH`] 倍时才重试。上限内 FIFO，顶掉只是「可能多试一次」。
    rejected_folds: std::sync::Arc<std::sync::Mutex<Vec<(String, u32)>>>,
}

impl Default for ContextEngine {
    fn default() -> Self {
        Self::new(
            RagPipeline::new(
                laji_core::RagSection::default(),
                None,
                None,
                None,
                Vec::new(),
            ),
            &ContextSection::default(),
            &VisionFallbackSection::default(),
        )
    }
}

impl ContextEngine {
    pub fn new(
        rag: RagPipeline,
        section: &ContextSection,
        vision_fallback: &VisionFallbackSection,
    ) -> Self {
        Self {
            pipeline: ContextPipeline::new(rag),
            compaction: CompactionConfig::from_section(section),
            personalized_repo_map: section.personalized_repo_map,
            envelope_dynamic_as_first_user: section.envelope_dynamic_as_first_user,
            projector_authoritative: section.projector_authoritative,
            session_memory_max_sessions: section.session_memory_max_sessions,
            session_memory_auto_remember: section.session_memory_auto_remember,
            session_memory_tokens: section.session_memory_tokens,
            query_refine_clarify: section.query_refine_clarify,
            injection_mode: section.injection_mode,
            pre_turn_snip: section.pre_turn_snip,
            skip_unchanged_dynamic: section.skip_unchanged_dynamic,
            slim_tool_schema: section.slim_tool_schema,
            prompt_phase_split: section.prompt_phase_split,
            text_only_after_terminal_tool: section.text_only_after_terminal_tool,
            compact_send_tool_schemas: section.compact_send_tool_schemas,
            pre_query_maintenance: section.pre_query_maintenance,
            pre_query_tool_compress: section.pre_query_tool_compress,
            pre_query_compact_history_tokens: section.pre_query_compact_history_tokens,
            chat_surface: section.chat_surface.clone(),
            intent_routing: section.intent_routing.clone(),
            media: section.media.clone(),
            vision_fallback: vision_fallback.clone(),
            side_spill_limits: SideSpillLimits::from_context(section),
            confirm_before_edit: section.confirm_before_edit,
            gates: std::sync::Arc::new(laji_core::GateRegistry::new()),
            gate_config: section.gates.clone(),
            compaction_lock: CompactionLock::default(),
            async_compact: AsyncCompactRegistry::default(),
            rejected_folds: Default::default(),
        }
    }

    pub fn pipeline(&self) -> &ContextPipeline {
        &self.pipeline
    }

    /// 拒绝记忆的上限：指纹不再变化时不该无限增长。
    const REJECTED_FOLDS_MAX: usize = 64;
    /// 被拒绝的折叠段要长大到多少倍才值得再试。
    ///
    /// 1.5 是保守取値：段变大往往是历史在长，而不是折叠真变划算；太小等于没记住，
    /// 太大等于永远不重试。P2 的持久锚点会把这里换成基于实测收益的判据。
    const FOLD_RETRY_GROWTH: f64 = 1.5;

    /// 这条锚点现在允许尝试折叠吗。
    fn fold_attempt_allowed(&self, anchor: &str, span_tokens: u32) -> bool {
        let Ok(g) = self.rejected_folds.lock() else {
            return true;
        };
        match g.iter().find(|(k, _)| k == anchor) {
            None => true,
            Some((_, rejected_at)) => {
                (span_tokens as f64) >= (*rejected_at as f64) * Self::FOLD_RETRY_GROWTH
            }
        }
    }

    /// 记下「这段不划算」，并刷新它的段长（下次只在明显变大时才重试）。
    fn note_fold_rejected(&self, anchor: &str, span_tokens: u32) {
        let Ok(mut g) = self.rejected_folds.lock() else {
            return;
        };
        match g.iter_mut().find(|(k, _)| k == anchor) {
            Some(entry) => entry.1 = span_tokens,
            None => g.push((anchor.to_string(), span_tokens)),
        }
        if g.len() > Self::REJECTED_FOLDS_MAX {
            let drop = g.len() - Self::REJECTED_FOLDS_MAX;
            g.drain(0..drop);
        }
    }

    pub async fn sources(
        &self,
        workspace: &Path,
        workspace_id: &str,
        user_prompt: &str,
        search_queries: &[String],
        repo_map_keywords: &[String],
        intent: &str,
        hints: &ContextHints,
        budget: &ContextBudget,
        injection_mode: ContextInjectionMode,
        bind_memory: bool,
    ) -> ContextSources {
        self.pipeline
            .bind_sources(
                workspace,
                workspace_id,
                user_prompt,
                search_queries,
                repo_map_keywords,
                intent,
                hints,
                budget,
                self.personalized_repo_map,
                injection_mode,
                bind_memory,
            )
            .await
    }

    pub fn measure(
        &self,
        messages: &[ChatMessage],
        baseline: Option<ProviderBaseline>,
        tools: &[ToolDefinition],
    ) -> TokenMeterReading {
        self.pipeline.measure(messages, baseline, tools)
    }

    pub fn breakdown(
        &self,
        messages: &[ChatMessage],
        baseline: Option<ProviderBaseline>,
        max_context_tokens: u32,
        recent_actions: Vec<String>,
        tools: &[ToolDefinition],
    ) -> ContextBreakdown {
        self.pipeline.breakdown(
            messages,
            baseline,
            max_context_tokens,
            recent_actions,
            tools,
        )
    }

    pub fn surface_revision(&self, messages: &[ChatMessage], tools: &[ToolDefinition]) -> u64 {
        surface_revision(messages, tool_schema_fingerprint(tools))
    }

    pub fn pre_query_tool_compress_enabled(
        &self,
        messages: &[ChatMessage],
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        max_context_tokens: u32,
        turns: u32,
        tools: &[ToolDefinition],
    ) -> bool {
        match self.pre_query_tool_compress {
            PreQueryToolCompress::Off => false,
            PreQueryToolCompress::Always => true,
            PreQueryToolCompress::Pressure => self.compaction.should_pre_query_compact(
                messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                max_context_tokens,
                false,
                self.pre_query_compact_history_tokens,
                turns,
                tools,
            ),
        }
    }

    /// 若后台摘要已完成，返回 `(outcome, messages)`。
    pub async fn take_async_compact(
        &self,
        run_id: &str,
    ) -> Option<(CompactionOutcome, Vec<ChatMessage>)> {
        self.async_compact.await_result(run_id).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn maybe_compact(
        &self,
        run_id: &str,
        workspace: Option<&std::path::Path>,
        messages: &mut Vec<ChatMessage>,
        last_input_tokens: u32,
        last_meter_message_count: usize,
        last_surface_revision: u64,
        max_context_tokens: u32,
        force_overflow: bool,
        bypass_should_compact: bool,
        model: &dyn ModelClient,
        summarize_model_cfg: &ModelConfig,
        tools: &[ToolDefinition],
    ) -> CompactResult {
        if !self.compaction.enabled() {
            return CompactResult::None;
        }
        let should = bypass_should_compact
            || self.compaction.should_compact(
                messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                max_context_tokens,
                force_overflow,
                tools,
            );
        if !should {
            return CompactResult::None;
        }

        self.compaction_lock
            .with_run(run_id, || async {
                let mut pipeline = CompactionPipeline::with_gates(&self.compaction, &self.gates);
                if let Some(ws) = workspace {
                    pipeline = pipeline.with_workspace(ws);
                }
                let messages_before_json =
                    serde_json::to_string(&*messages).unwrap_or_else(|_| "[]".to_string());
                let pre = pipeline.pre_compact(messages, true);
                let Some(plan) = pipeline.resolve_plan(messages, force_overflow) else {
                    return pre_only_if_changed(pre);
                };
                // 锚点身份 + 拒绝记忆：知道这段已经试过且不划算，就不再白付一次摘要调用。
                let anchor = fold_anchor_id(messages, &plan);
                let span_tokens = folded_span_tokens(messages, &plan);
                if !self.fold_attempt_allowed(&anchor, span_tokens) {
                    return pre_only_if_changed(pre);
                }

                let summary_tools = if self.compaction.send_tool_schemas {
                    tools
                } else {
                    &[]
                };
                match pipeline
                    .summarize_and_apply(
                        model,
                        summarize_model_cfg,
                        summary_tools,
                        messages,
                        &plan,
                        &pre,
                        &messages_before_json,
                    )
                    .await
                {
                    Some(outcome) => CompactResult::Done(outcome),
                    None => {
                        // 不划算（`summarize_and_apply` 已把历史回滚）：记住这段锚点。
                        self.note_fold_rejected(&anchor, span_tokens);
                        pre_only_if_changed(pre)
                    }
                }
            })
            .await
    }
}

fn pre_only_if_changed(pre: PreCompactReport) -> CompactResult {
    if pre.pruned_chars > 0
        || pre.extractive_chars > 0
        || pre.collapsed_reads > 0
        || pre.caveman_chars > 0
    {
        CompactResult::PreOnly(pre)
    } else {
        CompactResult::None
    }
}

#[cfg(test)]
mod fold_memory_tests {
    use super::*;

    #[test]
    fn rejected_fold_is_skipped_until_the_span_grows_enough() {
        let engine = ContextEngine::default();
        assert!(engine.fold_attempt_allowed("anchor-a", 1_000));
        engine.note_fold_rejected("anchor-a", 1_000);
        assert!(
            !engine.fold_attempt_allowed("anchor-a", 1_000),
            "同规模必须跳过"
        );
        assert!(
            !engine.fold_attempt_allowed("anchor-a", 1_400),
            "没长大到 1.5 倍就别重试"
        );
        assert!(engine.fold_attempt_allowed("anchor-a", 1_500));
        assert!(
            engine.fold_attempt_allowed("anchor-b", 10),
            "换锚点（新提问）即刻重试"
        );
    }

    #[test]
    fn rejected_fold_memory_is_bounded() {
        let engine = ContextEngine::default();
        for i in 0..(ContextEngine::REJECTED_FOLDS_MAX + 20) {
            engine.note_fold_rejected(&format!("anchor-{i}"), 100);
        }
        assert_eq!(
            engine.rejected_folds.lock().unwrap().len(),
            ContextEngine::REJECTED_FOLDS_MAX,
            "上限内 FIFO：顶掉只是「可能多试一次」，不能无限增长"
        );
    }
}
