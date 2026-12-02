//! # laji-intent
//!
//! 用户 prompt 意图识别与 ToolSurface 路由：规则层 + LLM query_refine + 合并策略。
//!
//! ## 分层
//!
//! - **领域类型**：[`laji_core::domain::intent`]（`QueryIntent`、`IntentRouteDecision`）
//! - **Port traits**：[`laji_core::ports::intent_router::IntentRouterPort`]、本 crate [`QueryRefinerPort`]
//! - **默认实现**：[`DefaultIntentRouter`]、[`DefaultQueryRefiner`]
//!
//! ## 插件扩展
//!
//! 替换路由器或 refine 实现时，在 runtime wiring 注入 `Arc<dyn IntentRouterPort>` /
//! `Arc<dyn QueryRefinerPort>`（见 `RunDeps`）。

pub mod default_router;
pub mod query_refine;
pub mod query_refiner;
pub mod query_terms;
pub mod router;
pub mod rules;

pub use default_router::DefaultIntentRouter;
pub use query_refine::{clarification_messages, refine_query, RefinedQuery};
pub use query_refiner::{DefaultQueryRefiner, QueryRefinerPort};
pub use query_terms::{
    clean_prompt_for_search, extract_prompt_paths, extract_search_terms, fallback_grep_terms,
    heuristic_search_queries, push_unique, truncate_term, MAX_SEARCH_QUERIES, MAX_TERM_CHARS,
};
pub use router::route_intent;
pub use rules::{classify_rules, is_pure_arithmetic};

pub use laji_core::{
    IntentRouteDecision, IntentRouteInput, IntentRouteTier, IntentRouterPort, IntentRoutingSection,
    QueryIntent, ToolSurface,
};
