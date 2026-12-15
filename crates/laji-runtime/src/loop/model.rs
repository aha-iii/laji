//! 模型调用、用量累计与回退链。

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use laji_context::{
    build_prompt_envelope, is_dynamic_context_message, ContextBreakdown, ContextBudget,
    ContextHints, ContextSources, PromptOptions, DYNAMIC_CONTEXT_PREFIX,
};
use laji_core::{
    internal_tool_name_from_wire, mcp_server_from_tool_name, parse_invalid_tool_wire_name,
    AgentError, AgentResult, ChatMessage, ModelConfig, ModelRouter, Role, TokenUsage,
    ToolDefinition, UsageRecord,
};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::McpConnectorExcluded;
use laji_tools::ToolRegistry;
use tracing::warn;

use crate::events::RunEventWriter;

use super::deps::RunDeps;

pub(crate) async fn router_read(deps: &RunDeps) -> tokio::sync::RwLockReadGuard<'_, ModelRouter> {
    deps.router.read().await
}

pub(crate) fn model_tool_definitions(tools: &ToolRegistry) -> Vec<ToolDefinition> {
    let mut definitions = tools.definitions();
    definitions.sort_by(|left, right| left.name.cmp(&right.name));
    definitions
}

/// 本 Run 的模型用量累计（`RunMetrics`）。
#[derive(Default)]
pub(crate) struct RunUsage {
    pub(crate) input_tokens: u32,
    pub(crate) output_tokens: u32,
    pub(crate) cache_read_tokens: u32,
    pub(crate) cost_usd_micros: u64,
    pub(crate) model_calls: u32,
    pub(crate) cached: bool,
}

impl RunUsage {
    /// 累计一次模型调用并写入 `usage` 表；写入失败只记日志（计费缺一行不应让 Run 失败）。
    pub(crate) fn record(
        &mut self,
        run_id: &str,
        deps: &RunDeps,
        model: &ModelConfig,
        usage: &TokenUsage,
        cost: u64,
        call_kind: &'static str,
    ) {
        self.input_tokens += usage.input_tokens;
        self.output_tokens += usage.output_tokens;
        self.cache_read_tokens += usage.cache_read_tokens;
        self.cost_usd_micros += cost;
        self.model_calls += 1;
        self.cached |= usage.cached;
        let rec = UsageRecord {
            run_id: run_id.to_string(),
            profile: model.profile.clone(),
            provider: model.provider.clone(),
            model_id: model.model_id.clone(),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_read_reported: Some(usage.cache_read_reported || usage.cache_read_tokens > 0),
            input_estimated: Some(usage.estimated),
            call_kind: Some(call_kind.into()),
            cost_usd_micros: cost,
            cached: usage.cached,
            ts_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        };
        if let Err(e) = deps.store.record_usage(&rec) {
            warn!(run_id, error = %e, "cannot record model usage");
        }
    }
}

/// 模型回退状态：连续可重试失败计数与当前模型（子 agent spawner 共享，切换后新子 Run 用新模型）。
pub(crate) struct FallbackState {
    pub(crate) consecutive_failures: u32,
    pub(crate) current: Arc<std::sync::RwLock<ModelConfig>>,
}

impl FallbackState {
    pub(crate) fn set_current(&self, model: &ModelConfig) {
        match self.current.write() {
            Ok(mut g) => *g = model.clone(),
            Err(poisoned) => *poisoned.into_inner() = model.clone(),
        }
    }
}

/// 可重试的模型失败：决定「重试同一模型」「切换回退 profile」还是「放弃」。
pub(crate) enum FallbackDecision {
    RetrySame,
    SwitchTo(ModelConfig),
    GiveUp,
}

pub(crate) fn decide_fallback(
    router: &ModelRouter,
    model: &ModelConfig,
    failures: u32,
) -> FallbackDecision {
    let threshold = router.fallback_after_failures();
    if threshold == 0 {
        return FallbackDecision::GiveUp;
    }
    if failures < threshold {
        return FallbackDecision::RetrySame;
    }
    match router.fallback_chain(model).into_iter().next() {
        Some(next) => FallbackDecision::SwitchTo(next),
        None => FallbackDecision::GiveUp,
    }
}

/// 模型网关拒绝某个工具 schema 时，仅摘掉该工具并重试；返回 `true` 表示已降级。
pub(crate) async fn try_exclude_tool_on_schema_error(
    run_id: &str,
    err_msg: &str,
    tools: &mut ToolRegistry,
    tool_defs: &mut Vec<ToolDefinition>,
    excluded: &mut HashSet<String>,
    messages: &mut Vec<ChatMessage>,
    workspace: &Path,
    hints: &ContextHints,
    budget: &ContextBudget,
    sources: &ContextSources,
    prompt_opts: &PromptOptions,
    writer: &mut RunEventWriter,
) -> AgentResult<bool> {
    let Some(wire) = parse_invalid_tool_wire_name(err_msg) else {
        warn!(run_id, error = %err_msg, "tool schema error but could not parse wire tool name");
        return Ok(false);
    };
    let Some(internal) = internal_tool_name_from_wire(&wire, tool_defs) else {
        warn!(run_id, wire = %wire, "tool schema error: parsed wire name not in current tool list");
        return Ok(false);
    };
    if !excluded.insert(internal.clone()) {
        return Ok(false);
    }
    *tools = tools.without_tool_names(std::slice::from_ref(&internal));
    *tool_defs = model_tool_definitions(tools);
    let envelope = build_prompt_envelope(
        workspace,
        hints,
        tool_defs,
        budget,
        sources,
        prompt_opts,
        "",
        None,
    );
    let static_text = envelope.static_text.clone();
    let dynamic_text = envelope.dynamic_text.clone();
    if let Some(sys) = messages.first_mut() {
        if sys.role == Role::System {
            *sys = ChatMessage::system(static_text.clone());
        }
    }
    if prompt_opts.envelope_dynamic_as_first_user {
        let context_index = messages
            .iter()
            .position(|m| m.role == Role::User && is_dynamic_context_message(&m.content));
        match (context_index, dynamic_text.is_empty()) {
            (Some(index), true) => {
                messages.remove(index);
            }
            (Some(index), false) => {
                messages[index] =
                    ChatMessage::user(format!("{DYNAMIC_CONTEXT_PREFIX}{dynamic_text}"));
            }
            (None, false) => {
                messages.push(ChatMessage::user(format!(
                    "{DYNAMIC_CONTEXT_PREFIX}{dynamic_text}"
                )));
            }
            (None, true) => {}
        }
    } else if let Some(sys) = messages.first_mut() {
        if sys.role == Role::System {
            *sys = ChatMessage::system(envelope.joined());
        }
    }
    let server = mcp_server_from_tool_name(&internal).unwrap_or_default();
    warn!(
        run_id,
        tool = %internal,
        server = %server,
        "excluding tool after invalid schema; retrying model call"
    );
    writer
        .emit(Payload::McpConnectorExcluded(McpConnectorExcluded {
            server,
            tool_name: internal,
            reason: err_msg.chars().take(300).collect(),
            tools_removed: 1,
        }))
        .await?;
    Ok(true)
}

pub(crate) fn model_error_message(err: &AgentError) -> Option<&str> {
    match err {
        AgentError::Model(m) | AgentError::ModelRetryable(m) => Some(m.as_str()),
        _ => None,
    }
}
