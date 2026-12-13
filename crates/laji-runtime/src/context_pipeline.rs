//! Context Plane 编排（runtime 层）：Bind → Meter → Breakdown。
//!
//! Domain 计量在 `laji-context::meter`；检索绑定委托 `laji-rag::RagPipeline`。

use std::path::Path;

use laji_context::{
    injection, is_media_only_turn, measure, surface_revision, tool_schema_fingerprint,
    ContextBreakdown, ContextBudget, ContextHints, ContextSources, ProviderBaseline, Snippet,
    TokenMeterInput, TokenMeterReading,
};
use laji_core::{ChatMessage, ContextInjectionMode, ToolDefinition};
use laji_rag::{BindRequest, RagPipeline};

/// Retrieval 绑定与 TokenMeter 读数的编排入口。
#[derive(Clone)]
pub struct ContextPipeline {
    rag: RagPipeline,
}

impl ContextPipeline {
    pub fn new(rag: RagPipeline) -> Self {
        Self { rag }
    }

    pub fn rag(&self) -> &RagPipeline {
        &self.rag
    }

    /// Plan + Bind：从 Retrieval Plane 拉 memory / 显式引用 / web·doc 片段。
    ///
    /// 代码索引已下线：`repo_map` 恒为空，仓库检索由 `builtin:grep` 在模型侧按需发起
    /// （见 `docs/代码检索去索引化-设计与迁移.md`）。
    pub async fn bind_sources(
        &self,
        workspace: &Path,
        workspace_id: &str,
        user_prompt: &str,
        search_queries: &[String],
        repo_map_keywords: &[String],
        intent: &str,
        hints: &ContextHints,
        budget: &ContextBudget,
        personalized_repo_map: bool,
        injection_mode: ContextInjectionMode,
        bind_retrieval: bool,
        bind_symbols: bool,
    ) -> ContextSources {
        let skip_retrieval = should_skip_pre_retrieval(user_prompt, search_queries, hints);
        let req = BindRequest {
            workspace: workspace.to_path_buf(),
            workspace_id: workspace_id.to_string(),
            user_prompt: user_prompt.to_string(),
            search_queries: search_queries.to_vec(),
            repo_map_keywords: repo_map_keywords.to_vec(),
            intent: intent.to_string(),
            skip_pre_retrieval: skip_retrieval,
            bind_repo_map: injection::should_bind_repo_map(injection_mode, hints),
            bind_snippets: bind_retrieval && injection::should_bind_snippets(injection_mode, hints),
            bind_memory: bind_retrieval,
            repo_map_chars: budget.repo_map_chars,
            snippet_count: budget.snippet_count as usize,
            snippets_chars: budget.snippets_chars,
            memory_chars: budget.memory_chars,
            attachments_total_chars: budget.attachments_total_chars,
            personalized_repo_map,
            repo_map_seeds: repo_map_seeds(hints),
            folder_paths: hints
                .folder_paths()
                .into_iter()
                .map(str::to_string)
                .collect(),
            symbol_names: if bind_symbols {
                hints.symbol_names().into_iter().map(str::to_string).collect()
            } else {
                Vec::new()
            },
            code_ranges: hints
                .code_ranges()
                .into_iter()
                .map(|(p, s, e)| (p.to_string(), s, e))
                .collect(),
        };
        let bound = self.rag.bind(&req).await;
        ContextSources {
            repo_map: bound.repo_map,
            snippets: bound
                .snippets
                .into_iter()
                .map(|s| Snippet {
                    path: s.path,
                    start_line: s.start_line,
                    end_line: s.end_line,
                    symbol: s.symbol,
                    text: s.text,
                })
                .collect(),
            formatted_memory: bound.formatted_memory,
            folder_context: bound.folder_context,
            explicit_context: bound.explicit_context,
            ..ContextSources::default()
        }
    }

    /// TokenMeter 读数（纯函数委托 + 可选 provider baseline）。
    pub fn measure(
        &self,
        messages: &[ChatMessage],
        baseline: Option<ProviderBaseline>,
        tools: &[ToolDefinition],
    ) -> TokenMeterReading {
        let tool_fp = tool_schema_fingerprint(tools);
        measure(&TokenMeterInput {
            messages,
            provider_baseline: baseline,
            surface_revision: surface_revision(messages, tool_fp),
        })
    }

    /// 组装 ContextBreakdown（供事件与 UI）。
    pub fn breakdown(
        &self,
        messages: &[ChatMessage],
        baseline: Option<ProviderBaseline>,
        max_context_tokens: u32,
        recent_actions: Vec<String>,
        tools: &[ToolDefinition],
    ) -> ContextBreakdown {
        let reading = self.measure(messages, baseline, tools);
        ContextBreakdown::from_reading(&reading, max_context_tokens, recent_actions)
    }
}

fn repo_map_seeds(hints: &ContextHints) -> Vec<String> {
    let mut out: Vec<String> = hints
        .open_files
        .iter()
        .chain(hints.explicit_paths.iter())
        .cloned()
        .collect();
    out.extend(hints.context_refs.iter().filter_map(|r| match r {
        laji_context::ContextRef::Folder { path } => Some(path.clone()),
        laji_context::ContextRef::CodeRange { path, .. } => Some(path.clone()),
        _ => None,
    }));
    out
}

fn should_skip_pre_retrieval(
    user_prompt: &str,
    search_queries: &[String],
    hints: &ContextHints,
) -> bool {
    if is_media_only_turn(user_prompt, hints) {
        return true;
    }
    fn trivial(s: &str) -> bool {
        let t = s.trim();
        if t.is_empty() || t.len() > 48 {
            return false;
        }
        if t.contains('/') || t.contains('\\') {
            return false;
        }
        if t.contains(".rs")
            || t.contains(".java")
            || t.contains(".ts")
            || t.contains(".go")
            || t.contains(".py")
        {
            return false;
        }
        t.chars()
            .all(|c| c.is_ascii_alphanumeric() || " +-*/=？?().，,".contains(c))
    }
    if trivial(user_prompt) {
        return true;
    }
    !search_queries.is_empty() && search_queries.iter().all(|q| trivial(q))
}
