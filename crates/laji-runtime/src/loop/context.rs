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
        total_usage.record(run_id, deps, summarize_model, u, cost, "compaction");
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

/// Reconcile explicitly selected sources while leaving query-dependent recall in place.
pub(super) fn merge_continuation_context(
    messages: &mut Vec<ChatMessage>,
    fresh: Option<ChatMessage>,
    preserve_last_user: bool,
) {
    use laji_context::{
        context_delta, context_reuse_blocks, context_sections, drop_sections,
        is_dynamic_context_message, is_revocable_header, strip_dynamic_context_prefix,
        supersede_recalled_blocks, tagged_recalled_blocks, DYNAMIC_CONTEXT_PREFIX,
    };
    let fresh_body = fresh.as_ref()
        .map(|message| strip_dynamic_context_prefix(&message.content)).unwrap_or_default();
    let refreshed_section = |header: &str| {
        header.starts_with("# mens0 episode ") || header == laji_context::memory::GLOBAL_MEMORY_HEADER
    };
    let selected: std::collections::HashMap<_, _> = context_sections(fresh_body).into_iter()
        .filter(|(header, _)| is_revocable_header(header) || refreshed_section(header))
        .collect();
    let fresh_tagged = tagged_recalled_blocks(fresh_body);
    messages.retain_mut(|message| {
        if message.role != laji_core::Role::User || !is_dynamic_context_message(&message.content) {
            return true;
        }
        let body = strip_dynamic_context_prefix(&message.content);
        // The old grouped attachment renderer used a fixed fence. Its body may
        // contain apparent top-level headings that cannot be attributed safely.
        if body.lines().any(|line| line == "# User-attached files") {
            return false;
        }
        let revoked: Vec<_> = context_sections(body).into_iter()
            .filter(|(header, text)| {
                if is_revocable_header(header) {
                    selected.get(header) != Some(text)
                } else {
                    refreshed_section(header)
                        && selected.get(header).is_some_and(|current| current != text)
                }
            })
            .map(|(header, _)| header)
            .collect();
        if !revoked.is_empty() {
            let kept = drop_sections(body, &revoked);
            if kept.is_empty() {
                return false;
            }
            message.content = format!("{DYNAMIC_CONTEXT_PREFIX}{kept}");
        }
        if !fresh_tagged.is_empty() {
            let body = strip_dynamic_context_prefix(&message.content);
            if let Some(rewritten) = supersede_recalled_blocks(body, &fresh_tagged) {
                message.content = format!("{DYNAMIC_CONTEXT_PREFIX}{rewritten}");
            }
        }
        true
    });
    let seen: Vec<_> = messages.iter()
        .filter(|message| message.role == laji_core::Role::User && is_dynamic_context_message(&message.content))
        .flat_map(|message| context_reuse_blocks(strip_dynamic_context_prefix(&message.content)))
        .collect();
    if let Some(delta) = context_delta(&seen, fresh_body) {
        let at = if preserve_last_user && messages.last().is_some_and(|m| m.role == laji_core::Role::User) {
            messages.len() - 1
        } else {
            messages.len()
        };
        messages.insert(at, ChatMessage::user(format!("{DYNAMIC_CONTEXT_PREFIX}{delta}")));
    }
}

/// Revalidate memory at the request boundary. On store failure, keep the request
/// usable and omit facts whose current version cannot be checked.
pub(super) async fn sanitize_recalled_facts(
    messages: &mut Vec<ChatMessage>,
    deps: &RunDeps,
    workspace_id: &str,
    mode: laji_core::MemoryMode,
) -> bool {
    use laji_context::{
        context_sections, drop_sections, is_dynamic_context_message, is_memory_context_header,
        strip_dynamic_context_prefix, DYNAMIC_CONTEXT_PREFIX,
    };
    use laji_context::memory::{global_memory_section, GLOBAL_MEMORY_HEADER};
    use laji_core::Role;
    use std::collections::{HashMap, HashSet};

    let carries_memory = |msg: &ChatMessage| {
        let context_message = msg.role == Role::User && is_dynamic_context_message(&msg.content);
        let inline_system = msg.role == Role::System && !deps.context.envelope_dynamic_as_first_user;
        (context_message || inline_system)
            && (msg.content.contains("# Memory") || msg.content.contains("# mens0")
                || msg.content.contains(GLOBAL_MEMORY_HEADER))
    };
    let headers: HashSet<_> = messages.iter()
        .filter(|msg| carries_memory(msg))
        .flat_map(|msg| context_sections(strip_dynamic_context_prefix(&msg.content)))
        .map(|(header, _)| header)
        .filter(|header| is_memory_context_header(header))
        .collect();
    if headers.is_empty() {
        return false;
    }

    let identified = deps.memory.has_identified_recall();
    let mut current = HashMap::new();
    let mut global = HashMap::new();
    if mode.injects() {
        let ids = |prefix: &str| -> Vec<_> {
            headers.iter().filter_map(|header| header.strip_prefix(prefix).map(str::to_owned)).collect()
        };
        let facts = ids("# Memory fact ");
        let episodes = ids("# mens0 episode ");
        let global_budgets: HashSet<_> = if headers.contains(GLOBAL_MEMORY_HEADER) {
            messages.iter().filter(|msg| carries_memory(msg))
                .flat_map(|msg| context_sections(strip_dynamic_context_prefix(&msg.content)))
                .filter(|(header, _)| header == GLOBAL_MEMORY_HEADER)
                .map(|(header, body)| header.chars().count() + 2 + body.chars().count())
                .collect()
        } else {
            HashSet::new()
        };
        if !facts.is_empty() || !episodes.is_empty() || !global_budgets.is_empty() {
            let memory = deps.memory.clone();
            let workspace_id = workspace_id.to_string();
            let threshold = deps.memory_policy.verified_threshold;
            (current, global) = laji_core::blocking::run_within(
                "context.active_memory",
                std::time::Duration::from_secs(2),
                move || {
                    let facts = memory.get_recalled_facts(&facts).unwrap_or_default()
                        .into_iter()
                        .filter(|entry| !entry.revoked && (
                            entry.workspace_id == workspace_id
                                || entry.workspace_id == laji_core::GLOBAL_WORKSPACE_ID
                        ))
                        .map(|entry| laji_memory::format_fact(&entry, threshold));
                    let episodes = memory.get_recalled_episodes(&workspace_id, &episodes)
                        .unwrap_or_default();
                    let sections = facts.chain(episodes)
                        .filter_map(|section| section.split_once("\n\n")
                            .map(|(header, body)| (header.to_owned(), body.to_owned())))
                        .collect();
                    let path = laji_core::memory::global_memory_path();
                    let global = global_budgets.into_iter().filter_map(|budget| {
                        let section = global_memory_section(&path, budget)?;
                        let (_, body) = section.split_once("\n\n")?;
                        Some((budget, body.to_owned()))
                    }).collect();
                    (sections, global)
                },
            ).await.unwrap_or_default();
        }
    }

    let mut changed = false;
    messages.retain_mut(|msg| {
        if !carries_memory(msg) {
            return true;
        }
        let body = strip_dynamic_context_prefix(&msg.content);
        let remove: Vec<_> = context_sections(body).into_iter()
            .filter(|(header, text)| {
                if !mode.injects() {
                    is_memory_context_header(header)
                } else if header == GLOBAL_MEMORY_HEADER {
                    let budget = header.chars().count() + 2 + text.chars().count();
                    global.get(&budget) != Some(text)
                } else if header.starts_with("# Memory fact ") || header.starts_with("# mens0 episode ") {
                    current.get(header) != Some(text)
                } else {
                    identified && (
                        header == "# Memory" || header.starts_with("# Memory (")
                            || header == "# mens0" || header.starts_with("# mens0 (")
                    )
                }
            })
            .map(|(header, _)| header)
            .collect();
        if remove.is_empty() {
            return true;
        }
        changed = true;
        let kept = drop_sections(body, &remove);
        if msg.role == Role::System {
            msg.content = kept;
            true
        } else if kept.is_empty() {
            false
        } else {
            msg.content = format!("{DYNAMIC_CONTEXT_PREFIX}{kept}");
            true
        }
    });
    changed
}
