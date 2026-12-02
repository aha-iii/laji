//! 上下文 breakdown、surface 投影与 L4 压缩编排。

use laji_context::{ContextBreakdown, ProviderBaseline};
use laji_core::{AgentResult, ChatMessage, ModelConfig, ToolDefinition};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{
    ContextBreakdown as ContextBreakdownProto, ContextCompacted, ToolResultPruned,
};
use laji_tools::ToolRegistry;
use tracing::warn;

use crate::compaction::{CompactResult, CompactionOutcome};
use crate::events::RunEventWriter;
use crate::session_tool_cache::sync_pruned_tool_cache;
use crate::surface_projector::SurfaceProjector;

use super::deps::RunDeps;
use super::model::{router_read, RunUsage};

pub(crate) fn meter_baseline(
    last_input_tokens: u32,
    last_meter_message_count: usize,
    last_surface_revision: u64,
) -> Option<ProviderBaseline> {
    if last_input_tokens > 0 {
        Some(ProviderBaseline {
            input_tokens: last_input_tokens,
            message_count: last_meter_message_count,
            surface_revision: last_surface_revision,
        })
    } else {
        None
    }
}

pub(crate) fn breakdown_to_proto(b: &ContextBreakdown) -> ContextBreakdownProto {
    ContextBreakdownProto {
        request_pressure_tokens: b.request_pressure_tokens,
        static_prefix_tokens: b.static_prefix_tokens,
        dynamic_context_tokens: b.dynamic_context_tokens,
        history_tokens: b.history_tokens,
        max_context_tokens: b.max_context_tokens,
        pressure_ratio: b.pressure_ratio,
        estimated_from_provider: b.estimated_from_provider,
        recent_actions: b.recent_actions.clone(),
    }
}

pub(crate) async fn emit_context_breakdown(
    deps: &RunDeps,
    writer: &mut RunEventWriter,
    run_id: &str,
    messages: &[ChatMessage],
    last_input_tokens: u32,
    last_meter_message_count: usize,
    last_surface_revision: u64,
    model: &ModelConfig,
    mut recent_actions: Vec<String>,
    tool_defs: &[ToolDefinition],
    recitation: Option<&str>,
) -> AgentResult<()> {
    let mut surface_messages = resolve_surface_messages(deps, run_id, messages);
    // recitation 不在持久 `messages` 里（只在模型请求副本末尾），计量必须显式补上，
    // 否则 breakdown 少算一块 token、压缩阈值判定会系统性偏松。
    laji_context::append_recitation(&mut surface_messages, recitation);
    if recent_actions.is_empty() {
        if let Ok(events) = deps.store.list_events(run_id, 0) {
            let projection =
                SurfaceProjector::project(messages, &events, deps.context.projector_authoritative);
            for anomaly in &projection.anomalies {
                warn!(run_id, anomaly = %anomaly, "surface projection anomaly");
            }
            recent_actions = projection.recent_actions;
        }
    }
    let breakdown = deps.context.breakdown(
        &surface_messages,
        meter_baseline(
            last_input_tokens,
            last_meter_message_count,
            last_surface_revision,
        ),
        laji_context::effective_context_window(model.max_context_tokens, &model.model_id),
        recent_actions,
        tool_defs,
    );
    writer
        .emit(Payload::ContextBreakdown(breakdown_to_proto(&breakdown)))
        .await?;
    Ok(())
}

/// 模型调用与 breakdown 用的 messages；`projector_authoritative` 时按 events 对齐 prune。
pub(crate) fn resolve_surface_messages(
    deps: &RunDeps,
    run_id: &str,
    messages: &[ChatMessage],
) -> Vec<ChatMessage> {
    if !deps.context.projector_authoritative {
        return messages.to_vec();
    }
    let Ok(events) = deps.store.list_events(run_id, 0) else {
        return messages.to_vec();
    };
    SurfaceProjector::project(messages, &events, true).messages
}

pub(crate) async fn emit_pruned_tool_events(
    deps: &RunDeps,
    writer: &mut RunEventWriter,
    run_id: &str,
    workspace_key: &str,
    session_root: &str,
    messages: &[ChatMessage],
    pruned_tools: &[crate::compaction::PrunedToolRecord],
) -> AgentResult<()> {
    for p in pruned_tools {
        if !deps
            .session_tool_cache
            .should_emit_prune(&p.call_id, &p.original_hash, p.chars_after)
        {
            continue;
        }
        writer
            .emit(Payload::ToolResultPruned(ToolResultPruned {
                call_id: p.call_id.clone(),
                chars_before: p.chars_before,
                chars_after: p.chars_after,
                original_hash: p.original_hash.clone(),
            }))
            .await?;
        if let Some(content) = &p.original_content {
            if let Err(e) =
                deps.store
                    .put_pruned_tool_blob(run_id, &p.call_id, &p.original_hash, content)
            {
                warn!(run_id, call_id = %p.call_id, error = %e, "failed to persist pruned tool blob");
            }
        }
    }
    sync_pruned_tool_cache(
        &deps.session_tool_cache,
        &deps.tools,
        workspace_key,
        session_root,
        messages,
        pruned_tools,
    );
    Ok(())
}

pub(crate) fn compaction_meter_actions(c: &CompactionOutcome) -> Vec<String> {
    let mut actions = Vec::new();
    for p in &c.pruned_tools {
        actions.push(format!("pruned:{}", p.call_id));
    }
    if c.pruned_chars > 0 && c.pruned_tools.is_empty() {
        actions.push(format!("pruned:{}chars", c.pruned_chars));
    }
    if c.collapsed_reads > 0 {
        actions.push(format!("collapsed:{}reads", c.collapsed_reads));
    }
    // 图片降级要在 Context 侧栏可见：用户看到的应是「3 张图压成引用」，
    // 而不是过几轮发现模型「突然看不到图了」。
    if c.downsampled_images > 0 {
        actions.push(format!("images_downsampled:{}", c.downsampled_images));
    }
    if c.stripped_images > 0 {
        actions.push(format!("images_stripped:{}", c.stripped_images));
    }
    actions.push(format!("compact:{}", c.compaction_id));
    actions
}

pub(crate) async fn apply_compaction_outcome(
    deps: &RunDeps,
    writer: &mut RunEventWriter,
    run_id: &str,
    workspace_key: &str,
    session_root: &str,
    messages: &mut Vec<ChatMessage>,
    c: CompactionOutcome,
    summarize_model: &ModelConfig,
    model: &ModelConfig,
    tool_defs: &[ToolDefinition],
    total_usage: &mut RunUsage,
) -> AgentResult<()> {
    emit_pruned_tool_events(
        deps,
        writer,
        run_id,
        workspace_key,
        session_root,
        messages,
        &c.pruned_tools,
    )
    .await?;
    if let Some(arch) = &c.archive {
        use laji_core::CompactionArchiveRecord;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if let Err(e) = deps.store.put_compaction_archive(&CompactionArchiveRecord {
            compaction_id: c.compaction_id.clone(),
            run_id: run_id.to_string(),
            created_at_ms: now_ms,
            messages_before_json: arch.messages_before_json.clone(),
            replaced_middle_json: arch.replaced_middle_json.clone(),
            summary_text: arch.summary_text.clone(),
        }) {
            warn!(run_id, compaction_id = %c.compaction_id, error = %e, "failed to persist compaction archive");
        }
    }
    if let Some(u) = &c.usage {
        let cost = router_read(deps).await.cost_micros(summarize_model, u);
        total_usage.record(run_id, deps, summarize_model, u, cost);
    }
    deps.store.replace_messages(run_id, messages)?;
    let actions = compaction_meter_actions(&c);
    writer
        .emit(Payload::ContextCompacted(ContextCompacted {
            before_tokens: c.before_tokens,
            after_tokens: c.after_tokens,
            messages_before: c.messages_before,
            messages_after: c.messages_after,
            summarized_by_model: c.summarized_by_model,
            pruned_chars: c.pruned_chars,
            collapsed_reads: c.collapsed_reads,
            cache_aware_summary: c.cache_aware_summary,
            compaction_id: c.compaction_id,
            stripped_images: c.stripped_images,
            downsampled_images: c.downsampled_images,
            omitted_image_paths: c.omitted_image_paths.clone(),
        }))
        .await?;
    let rev = deps.context.surface_revision(messages, tool_defs);
    emit_context_breakdown(
        deps,
        writer,
        run_id,
        messages,
        0,
        messages.len(),
        rev,
        model,
        actions,
        tool_defs,
        None,
    )
    .await?;
    Ok(())
}

pub(crate) async fn apply_pre_compact_report(
    deps: &RunDeps,
    writer: &mut RunEventWriter,
    run_id: &str,
    workspace_key: &str,
    session_root: &str,
    messages: &mut Vec<ChatMessage>,
    pre: crate::compaction::PreCompactReport,
    model: &ModelConfig,
    tool_defs: &[ToolDefinition],
) -> AgentResult<()> {
    emit_pruned_tool_events(
        deps,
        writer,
        run_id,
        workspace_key,
        session_root,
        messages,
        &pre.pruned_tools,
    )
    .await?;
    deps.store.replace_messages(run_id, messages)?;
    let rev = deps.context.surface_revision(messages, tool_defs);
    emit_context_breakdown(
        deps,
        writer,
        run_id,
        messages,
        0,
        messages.len(),
        rev,
        model,
        pre.actions,
        tool_defs,
        None,
    )
    .await?;
    Ok(())
}

pub(crate) async fn try_compact_run_context(
    deps: &RunDeps,
    writer: &mut RunEventWriter,
    run_id: &str,
    workspace_root: &std::path::Path,
    workspace_key: &str,
    session_root: &str,
    messages: &mut Vec<ChatMessage>,
    last_input_tokens: u32,
    last_meter_message_count: usize,
    last_surface_revision: u64,
    force_overflow: bool,
    bypass_should_compact: bool,
    model: &ModelConfig,
    tool_defs: &[ToolDefinition],
    total_usage: &mut RunUsage,
) -> AgentResult<bool> {
    let summarize_model = router_read(deps).await.summarize_model(model);
    if let Some((c, new_messages)) = deps.context.take_async_compact(run_id).await {
        *messages = new_messages;
        apply_compaction_outcome(
            deps,
            writer,
            run_id,
            workspace_key,
            session_root,
            messages,
            c,
            &summarize_model,
            model,
            tool_defs,
            total_usage,
        )
        .await?;
        return Ok(true);
    }
    match deps
        .context
        .maybe_compact(
            run_id,
            Some(workspace_root),
            messages,
            last_input_tokens,
            last_meter_message_count,
            last_surface_revision,
            laji_context::effective_context_window(model.max_context_tokens, &model.model_id),
            force_overflow,
            bypass_should_compact,
            deps.model_client.as_ref(),
            &summarize_model,
            tool_defs,
        )
        .await
    {
        CompactResult::None => Ok(false),
        CompactResult::PreOnly(pre) => {
            apply_pre_compact_report(
                deps,
                writer,
                run_id,
                workspace_key,
                session_root,
                messages,
                pre,
                model,
                tool_defs,
            )
            .await?;
            Ok(true)
        }
        CompactResult::Done(c) => {
            apply_compaction_outcome(
                deps,
                writer,
                run_id,
                workspace_key,
                session_root,
                messages,
                c,
                &summarize_model,
                model,
                tool_defs,
                total_usage,
            )
            .await?;
            Ok(true)
        }
    }
}
