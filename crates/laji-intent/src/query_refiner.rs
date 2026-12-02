//! Query refine Port：插件 / 扩展 registry 可替换默认 [`DefaultQueryRefiner`]。

use async_trait::async_trait;
use laji_context::ContextHints;
use laji_core::{AgentResult, ChatMessage, ModelClient, ModelConfig};

use crate::query_refine::{refine_query, RefinedQuery};

/// 将用户 prompt 归纳为检索 query + intent 字符串（可选 LLM）。
#[async_trait]
pub trait QueryRefinerPort: Send + Sync {
    async fn refine(
        &self,
        user_prompt: &str,
        hints: &ContextHints,
        history: &[ChatMessage],
        model: Option<(&dyn ModelClient, &ModelConfig)>,
        allow_clarify: bool,
    ) -> AgentResult<RefinedQuery>;
}

/// 内置 refine：规则层 + 可选 LLM（见 [`refine_query`]）。
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultQueryRefiner;

#[async_trait]
impl QueryRefinerPort for DefaultQueryRefiner {
    async fn refine(
        &self,
        user_prompt: &str,
        hints: &ContextHints,
        history: &[ChatMessage],
        model: Option<(&dyn ModelClient, &ModelConfig)>,
        allow_clarify: bool,
    ) -> AgentResult<RefinedQuery> {
        refine_query(user_prompt, hints, history, model, allow_clarify).await
    }
}
