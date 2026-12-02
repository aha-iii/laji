//! 用户问题归纳与清洗：规则层 + 可选 LLM 结构化改写，供索引预检索与歧义澄清。

use laji_context::ContextHints;
use laji_core::{
    AgentResult, ChatMessage as CoreChatMessage, ModelChunk, ModelClient, ModelConfig, TokenUsage,
};
use serde::Deserialize;
use tracing::warn;

use crate::query_terms::{heuristic_search_queries, push_unique, MAX_SEARCH_QUERIES};

/// 问题理解结果；`user_prompt` 始终保留用户原文，检索用 `search_queries`。
#[derive(Debug, Clone)]
pub struct RefinedQuery {
    pub search_queries: Vec<String>,
    pub intent: String,
    pub needs_clarification: bool,
    pub clarification_question: Option<String>,
    pub refined_by_model: bool,
    pub usage: Option<TokenUsage>,
}

impl RefinedQuery {
    /// 未启用 refine 时的回退：原文 + 规则层 query。
    pub fn passthrough(user_prompt: &str, hints: &ContextHints) -> Self {
        let mut search_queries = heuristic_search_queries(user_prompt, hints);
        if search_queries.is_empty() {
            let t = user_prompt.trim();
            if !t.is_empty() {
                search_queries.push(t.to_string());
            }
        }
        Self {
            search_queries,
            intent: String::new(),
            needs_clarification: false,
            clarification_question: None,
            refined_by_model: false,
            usage: None,
        }
    }

    pub fn repo_map_keywords(&self, user_prompt: &str) -> Vec<String> {
        let mut kws = vec![user_prompt.to_string()];
        kws.extend(self.search_queries.clone());
        kws
    }
}

#[derive(Debug, Deserialize)]
struct LlmRefineResponse {
    #[serde(default)]
    search_queries: Vec<String>,
    #[serde(default)]
    intent: String,
    #[serde(default)]
    needs_clarification: bool,
    #[serde(default)]
    clarification_question: String,
}

const REFINE_SYSTEM: &str = r#"You refine user questions for a code-agent retrieval step.
Output ONLY valid JSON (no markdown fences) with keys:
- search_queries: string[] (1-3 concise search phrases for codebase index; include file/symbol names if inferable from context; never invent paths)
- intent: one of explain|fix|find|implement|refactor|test|general|off_repo|other
- needs_clarification: boolean (true only when the task is impossible to act on without one missing fact)
- clarification_question: string (one short question in the user's language when needs_clarification; else "")

Rules:
- Do not rewrite the user's goal; extract searchable terms.
- Prefer concrete identifiers over vague words.
- If open files / paths are given, use them.
- intent=general for basic math/trivia unrelated to any codebase; intent=off_repo for weather, news, shopping, etc.
- When intent is general or off_repo, search_queries may be empty.
- needs_clarification=true only for severe ambiguity (e.g. "fix it", "that bug" with zero context and no open files).
"#;

const REFINE_MAX_OUTPUT_TOKENS: u32 = 512;

/// 规则层 + 可选 LLM；子 Run / 续接 / 空 prompt 跳过 LLM。
pub async fn refine_query(
    user_prompt: &str,
    hints: &ContextHints,
    history: &[CoreChatMessage],
    model: Option<(&dyn ModelClient, &ModelConfig)>,
    allow_clarify: bool,
) -> AgentResult<RefinedQuery> {
    let trimmed = user_prompt.trim();
    if trimmed.is_empty() {
        return Ok(RefinedQuery::passthrough(user_prompt, hints));
    }

    let mut base = RefinedQuery::passthrough(trimmed, hints);

    let Some((client, cfg)) = model else {
        return Ok(base);
    };

    if !history.is_empty() {
        return Ok(base);
    }

    match llm_refine(client, cfg, trimmed, hints).await {
        Ok((parsed, usage)) => {
            merge_llm_into(&mut base, parsed, allow_clarify);
            base.refined_by_model = true;
            base.usage = usage;
            Ok(base)
        }
        Err(e) => {
            warn!(error = %e, "query refine LLM failed; using heuristic queries");
            Ok(base)
        }
    }
}

fn merge_llm_into(base: &mut RefinedQuery, parsed: LlmRefineResponse, allow_clarify: bool) {
    if !parsed.intent.trim().is_empty() {
        base.intent = parsed.intent.trim().to_string();
    }
    for q in parsed.search_queries {
        let t = q.trim();
        if !t.is_empty() {
            push_unique(&mut base.search_queries, t.to_string());
        }
    }
    base.search_queries.truncate(MAX_SEARCH_QUERIES);

    if allow_clarify
        && parsed.needs_clarification
        && !parsed.clarification_question.trim().is_empty()
    {
        base.needs_clarification = true;
        base.clarification_question = Some(parsed.clarification_question.trim().to_string());
    }
}

async fn llm_refine(
    model: &dyn ModelClient,
    model_cfg: &ModelConfig,
    user_prompt: &str,
    hints: &ContextHints,
) -> AgentResult<(LlmRefineResponse, Option<TokenUsage>)> {
    use futures::StreamExt;

    let mut cfg = model_cfg.clone();
    cfg.max_output_tokens = REFINE_MAX_OUTPUT_TOKENS.min(cfg.max_output_tokens.max(256));
    cfg.temperature = Some(0.0);

    let context_block = format_refine_context(user_prompt, hints);
    let messages = vec![
        CoreChatMessage::system(REFINE_SYSTEM),
        CoreChatMessage::user(context_block),
    ];

    let mut stream = model.chat_stream(&messages, &[], &cfg).await?;
    let mut out = String::new();
    let mut usage = None;
    while let Some(chunk) = stream.next().await {
        match chunk? {
            ModelChunk::TextDelta(t) => out.push_str(&t),
            ModelChunk::Done { usage: u } => usage = Some(u),
            _ => {}
        }
    }

    let parsed = parse_refine_json(&out)?;
    Ok((parsed, usage))
}

fn format_refine_context(user_prompt: &str, hints: &ContextHints) -> String {
    let mut s = format!("User question:\n{user_prompt}\n");
    if !hints.open_files.is_empty() {
        s.push_str("\nOpen files:\n");
        for f in &hints.open_files {
            s.push_str(&format!("- {f}\n"));
        }
    }
    if !hints.explicit_paths.is_empty() {
        s.push_str("\nExplicit paths:\n");
        for p in &hints.explicit_paths {
            s.push_str(&format!("- {p}\n"));
        }
    }
    if !hints.ui_locale.trim().is_empty() {
        s.push_str(&format!("\nUI locale: {}\n", hints.ui_locale.trim()));
    }
    s
}

fn parse_refine_json(text: &str) -> AgentResult<LlmRefineResponse> {
    let trimmed = text.trim();
    let json_str = extract_json_object(trimmed);
    serde_json::from_str(json_str).map_err(|e| {
        laji_core::AgentError::Other(format!("query refine JSON parse: {e}; raw={json_str}"))
    })
}

fn extract_json_object(s: &str) -> &str {
    if let Some(start) = s.find('{') {
        if let Some(end) = s.rfind('}') {
            if end > start {
                return &s[start..=end];
            }
        }
    }
    s
}

/// 歧义澄清 Run：system + user + assistant 一问即完成。
pub fn clarification_messages(
    workspace: &std::path::Path,
    user_prompt: &str,
    hints: &ContextHints,
    tools: &[laji_core::ToolDefinition],
    budget: &laji_context::ContextBudget,
    sources: &laji_context::ContextSources,
    opts: &laji_context::PromptOptions,
    question: &str,
) -> Vec<CoreChatMessage> {
    let mut msgs = laji_context::build_initial_messages(
        workspace,
        user_prompt,
        hints,
        tools,
        &[],
        budget,
        sources,
        opts,
    );
    msgs.push(CoreChatMessage::assistant(question));
    msgs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_refine_json_strips_fences() {
        let raw = r#"Here is the result:
{"search_queries":["login export"],"intent":"implement","needs_clarification":false,"clarification_question":""}
"#;
        let p = parse_refine_json(raw).unwrap();
        assert_eq!(p.search_queries[0], "login export");
        assert!(!p.needs_clarification);
    }

    #[tokio::test]
    async fn passthrough_without_model() {
        let q = refine_query("fix login bug", &ContextHints::default(), &[], None, true)
            .await
            .unwrap();
        assert!(!q.refined_by_model);
        assert!(!q.search_queries.is_empty());
    }
}
