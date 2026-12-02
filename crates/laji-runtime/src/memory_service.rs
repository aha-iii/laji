//! Memory V3 编排：recall 注入、Run 终态 extract / consolidate。

use std::path::Path;
use std::sync::Arc;

use laji_core::memory::project_memory_path;
use laji_core::{append_memory_ops, append_memory_ops_for_session, resolve_session_root};
use laji_core::{
    ChatMessage, MemorySource, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest, Role, RunKind,
    SessionStore, StreamLimits, GLOBAL_WORKSPACE_ID,
};
use laji_memory::{
    duplicate_ids_to_revoke, extract_candidates, messages_contain_remember_tool, plan_profile,
    should_consolidate, Admission, AdmissionPolicy, MemoryPolicy,
};
use serde_json::json;
use tracing::{info, warn};

use crate::events::{EventBus, RunEventWriter};
use crate::memory_extract::{run_fact_extract, FactExtractConfig};
use crate::memory_induction::ModelCaller;

/// Run 终态后：extract candidate facts；可选 consolidate / profile。
///
/// **只有 session 根（`RunKind::Root`）Run 才有资格写工作区级记忆。** 子 agent 的结论经
/// 委派结果回流主干，那是唯一通道；让它直接写项目记忆会把子任务的中间结论混进项目语义层
/// （见 `docs/design/memory-architecture-review.md` §4 L5 / §7 P2-3）。
#[allow(clippy::too_many_arguments)]
pub fn post_run_memory_maintenance(
    memory: Arc<dyn MemoryStore>,
    store: Arc<dyn SessionStore>,
    bus: EventBus,
    stream_limits: StreamLimits,
    workspace_id: String,
    workspace: std::path::PathBuf,
    run_id: String,
    policy: MemoryPolicy,
    extract_config: FactExtractConfig,
    // LLM 抽取的调用点；`None` = 没有可用模型，退回规则式触发词表。
    call_model: Option<Arc<ModelCaller>>,
) {
    let kind = store.get_run(&run_id).ok().map(|r| r.kind);
    if kind != Some(RunKind::Root) {
        info!(run_id, kind = ?kind, "skip workspace-level memory maintenance (non-root run)");
        return;
    }
    if policy.profile_enabled {
        let mem = memory.clone();
        let ws_id = workspace_id.clone();
        let profile_policy = policy.clone();
        tokio::spawn(async move {
            if let Err(e) = build_profile(&*mem, &ws_id, &profile_policy).await {
                warn!(workspace_id = %ws_id, error = %e, "memory profile build failed");
            }
        });
    }
    if policy.extract_on_run_end {
        let mem = memory.clone();
        let st = store.clone();
        let ws_id = workspace_id.clone();
        let ws = workspace.clone();
        let rid = run_id.clone();
        let extract_policy = policy.clone();
        let ev_bus = bus.clone();
        let extract_cfg = extract_config;
        let caller = call_model;
        tokio::spawn(async move {
            if let Err(e) = run_extract(
                &*mem,
                st,
                &ev_bus,
                stream_limits,
                &ws_id,
                &ws,
                &rid,
                &extract_policy,
                &extract_cfg,
                caller.as_deref(),
            )
            .await
            {
                warn!(run_id = %rid, error = %e, "memory extract failed");
            }
        });
    }
    if policy.consolidate_enabled {
        let mem = memory.clone();
        let ws_id = workspace_id;
        let consolidate_policy = policy;
        tokio::spawn(async move {
            if let Err(e) = maybe_consolidate(&*mem, &ws_id, &consolidate_policy).await {
                warn!(workspace_id = %ws_id, error = %e, "memory consolidate failed");
            }
        });
    }
}

/// 中断桩文本：末条助手消息命中 [`laji_core::memory::is_runtime_noise`] 时返回它的预览。
fn interrupted_run(messages: &[ChatMessage]) -> Option<String> {
    let last = messages
        .iter()
        .rev()
        .find(|message| message.role == Role::Assistant)?;
    let text = last.content.trim();
    if text.is_empty() || !laji_core::memory::is_runtime_noise(text) {
        return None;
    }
    Some(text.chars().take(120).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_run_only_flags_terminal_noise() {
        // 被预算切断：末条助手文本是桩 → 不当成可抽取的会话。
        let cut = vec![
            ChatMessage::user("跑一下测试"),
            ChatMessage::assistant("(stopped: wall clock budget of 1000s reached)"),
        ];
        assert!(interrupted_run(&cut).is_some());

        // 正常收尾：即使前面出现过桩文本，末条是结论就不算中断。
        let done = vec![
            ChatMessage::assistant("(stopped: model returned an empty response) 重试后成功"),
            ChatMessage::assistant("结论：测试全绿"),
        ];
        assert!(interrupted_run(&done).is_none());

        // 没有助手消息（例如长工具链收尾）：不推断，照常走抽取。
        assert!(interrupted_run(&[ChatMessage::user("只有用户消息")]).is_none());
    }
}

/// extract 单条写入 → `MemoryWritten` 事件（Run 终态后补发；writer 从 store 续 seq）。
async fn emit_extract_event(writer: &mut RunEventWriter, outcome: &MemoryWriteOutcome, note: &str) {
    let (outcome_str, entry_id, reason) = match outcome {
        MemoryWriteOutcome::Appended { id } => ("appended", Some(id.clone()), None),
        MemoryWriteOutcome::Duplicate { existing_id } => {
            ("duplicate", Some(existing_id.clone()), None)
        }
        MemoryWriteOutcome::Rejected { reason } => ("rejected", None, Some(reason.clone())),
        MemoryWriteOutcome::Conflict {
            existing_id,
            reason,
        } => ("conflict", Some(existing_id.clone()), Some(reason.clone())),
        MemoryWriteOutcome::Deferred { reason } => ("deferred", None, Some(reason.clone())),
    };
    if let Err(e) = writer
        .emit(laji_protocol::v1::run_event::Payload::MemoryWritten(
            laji_protocol::v1::MemoryWritten {
                action: "extract".into(),
                outcome: outcome_str.into(),
                note: note.chars().take(200).collect(),
                entry_id: entry_id.unwrap_or_default(),
                reason: reason.unwrap_or_default(),
            },
        ))
        .await
    {
        warn!(error = %e, "failed to emit memory_written (extract)");
    }
}

async fn run_extract(
    memory: &dyn MemoryStore,
    store: Arc<dyn SessionStore>,
    bus: &EventBus,
    stream_limits: StreamLimits,
    workspace_id: &str,
    workspace: &Path,
    run_id: &str,
    policy: &MemoryPolicy,
    extract_config: &FactExtractConfig,
    call_model: Option<&ModelCaller>,
) -> laji_core::AgentResult<()> {
    if !policy.write_gate.extract_user_facts {
        return Ok(());
    }
    let messages = store.load_messages(run_id)?;
    if messages_contain_remember_tool(&messages) {
        return Ok(());
    }
    // 被预算 / 故障中断的 Run 不做事实抽取：末条助手文本是 `(stopped: …)` 桩，
    // 抽取它等于把「中断事实」记成用户说过的话（历史导出里这类噪声条目占 36%）。
    // 两个后端共用这道前置门——它判的是「Run 的状态」，不是候选内容，所以只能在此拦；
    // 内容层面的准入各后端自理（legacy 走 `laji_memory::admission`，mens0_embedded 走
    // `mens0_core::admission`，两侧规则同名同口径）。
    if let Some(noise) = interrupted_run(&messages) {
        info!(run_id, noise = %noise, "skip memory extract for interrupted run");
        append_memory_ops(
            "admission_reject",
            json!({
                "workspace_id": workspace_id,
                "source": "session",
                "rule": "interrupted_run",
                "reason": "running noise at terminal assistant message",
                "content_preview": noise,
            }),
        );
        return Ok(());
    }
    let mut writer = RunEventWriter::open(
        run_id.to_string(),
        store.clone(),
        bus.clone(),
        None,
        stream_limits,
    )
    .ok();
    let mens0_report = memory.ingest_conversation(workspace_id, run_id, &messages, true)?;
    let mens0_facts = mens0_report
        .as_ref()
        .map(|report| report.facts_extracted)
        .unwrap_or(0);
    if let Some(report) = &mens0_report {
        if report.facts_written > 0 || report.duplicates > 0 || report.rejected > 0 {
            info!(
                run_id,
                extracted = report.facts_extracted,
                written = report.facts_written,
                "memory ingest (mens0) finished"
            );
        }
        if let Ok(last_seq) = store.last_event_seq(run_id) {
            let _ = memory.set_last_extracted_event_seq(workspace_id, last_seq);
        }
        let _ = memory.export_markdown(workspace_id, &project_memory_path(workspace));
    }
    // LLM 抽取：规则表在真实对话里几乎不命中（生产库 1519 次抽取产出 0 条），有可用模型时
    // 它才是真正写记忆的那条路。mes0 内核已经抽到东西就不重复问一次模型。
    if let Some(caller) = call_model {
        if mens0_facts == 0 {
            run_fact_extract(
                memory,
                workspace_id,
                run_id,
                &messages,
                extract_config,
                caller,
            )
            .await?;
            let _ = memory.export_markdown(workspace_id, &project_memory_path(workspace));
        }
        return Ok(());
    }
    if mens0_report.is_some() {
        return Ok(());
    }
    let mut extract_writes = Vec::new();
    // 写入准入：自动抽取的候选必须过内容关（运行噪声 / 纯数字 / 过短 / 半句 / 过程叙述）。
    // 用户确认的来源（`builtin:remember` / CLI / settings）不经此门——用户说记就得记。
    let admission = AdmissionPolicy::default();
    for req in extract_candidates(&messages, workspace_id) {
        if let Admission::Reject { rule, reason } = admission.evaluate_request(&req) {
            info!(run_id, rule, reason = %reason, "extract candidate rejected by admission");
            append_memory_ops(
                "admission_reject",
                json!({
                    "workspace_id": workspace_id,
                    "source": req.source.as_str(),
                    "rule": rule,
                    "reason": reason,
                    "content_preview": req.content.chars().take(200).collect::<String>(),
                }),
            );
            extract_writes.push(json!({ "status": "rejected", "rule": rule, "reason": reason }));
            continue;
        }
        let note = req.content.clone();
        let outcome = memory.write(&req)?;
        if let Some(writer) = writer.as_mut() {
            emit_extract_event(writer, &outcome, &note).await;
        }
        match outcome {
            MemoryWriteOutcome::Appended { id } => {
                extract_writes.push(json!({ "id": id, "status": "appended" }));
            }
            MemoryWriteOutcome::Duplicate { existing_id } => {
                extract_writes.push(json!({ "existing_id": existing_id, "status": "duplicate" }));
            }
            MemoryWriteOutcome::Rejected { reason } => {
                warn!(run_id, reason = %reason, "extract write rejected");
                extract_writes.push(json!({ "status": "rejected", "reason": reason }));
            }
            MemoryWriteOutcome::Conflict {
                existing_id,
                reason,
            } => {
                warn!(run_id, existing_id = %existing_id, reason = %reason, "extract conflict");
                extract_writes.push(json!({
                    "status": "conflict",
                    "existing_id": existing_id,
                    "reason": reason
                }));
            }
            MemoryWriteOutcome::Deferred { reason } => {
                // 自动抽取撞上与已有条目相似的新事实：不落库，但也不是拒绝。
                // 用户可在记忆面板里手动合并；这里只如实记审计。
                info!(run_id, reason = %reason, "extract write deferred");
                extract_writes.push(json!({ "status": "deferred", "reason": reason }));
            }
        }
    }
    if !extract_writes.is_empty() {
        let session_root =
            resolve_session_root(run_id, store.as_ref()).unwrap_or_else(|_| run_id.to_string());
        append_memory_ops_for_session(
            &session_root,
            run_id,
            "extract",
            json!({ "workspace_id": workspace_id, "writes": extract_writes }),
        );
        info!(
            run_id,
            count = extract_writes.len(),
            "memory extract finished"
        );
    }
    if let Ok(last_seq) = store.last_event_seq(run_id) {
        let _ = memory.set_last_extracted_event_seq(workspace_id, last_seq);
    }
    let _ = memory.export_markdown(workspace_id, &project_memory_path(workspace));
    Ok(())
}

/// 终态归纳：把用户确认过的**跨项目偏好**升格进全局命名空间（`__global__`）。
///
/// 判定与理由与 CLI `laji memory profile` 共用 `laji_memory::plan_profile`，
/// 不做第二套规则，否则「自动跑一次」与「手动跑一次」结果会不一致。
async fn build_profile(
    memory: &dyn MemoryStore,
    workspace_id: &str,
    policy: &MemoryPolicy,
) -> laji_core::AgentResult<()> {
    let entries = memory.list_for_workspace(workspace_id)?;
    let plan = plan_profile(&entries, policy.profile_max_entries);
    let ids = plan.promote_ids();
    if ids.is_empty() {
        return Ok(());
    }
    let mut promoted = 0usize;
    for item in plan.items.iter().filter(|i| ids.contains(&i.entry.id)) {
        let req = MemoryWriteRequest {
            workspace_id: GLOBAL_WORKSPACE_ID.to_string(),
            content: item.entry.content.clone(),
            source: MemorySource::UserConfirmed,
            confidence: Some(1.0),
            tool_name: Some("memory:profile".into()),
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        match memory.write(&req)? {
            MemoryWriteOutcome::Appended { .. } => promoted += 1,
            MemoryWriteOutcome::Duplicate { .. } => {}
            MemoryWriteOutcome::Rejected { reason } => {
                warn!(reason = %reason, "profile promote rejected")
            }
            MemoryWriteOutcome::Conflict {
                existing_id,
                reason,
            } => warn!(existing_id = %existing_id, reason = %reason, "profile promote conflict"),
            MemoryWriteOutcome::Deferred { reason } => {
                warn!(reason = %reason, "profile promote deferred")
            }
        }
    }
    append_memory_ops(
        "profile_promote",
        json!({
            "workspace_id": workspace_id,
            "candidates": ids.len(),
            "promoted": promoted,
        }),
    );
    info!(workspace_id, promoted, "memory profile build finished");
    Ok(())
}

async fn maybe_consolidate(
    memory: &dyn MemoryStore,
    workspace_id: &str,
    policy: &MemoryPolicy,
) -> laji_core::AgentResult<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let sessions = memory.bump_consolidate_session_counter(workspace_id)?;
    let (last_ms, _) = memory.consolidate_meta(workspace_id)?;
    if !should_consolidate(
        last_ms,
        sessions,
        now,
        policy.consolidate_interval_hours,
        policy.consolidate_min_sessions,
    ) {
        return Ok(());
    }
    let entries = memory.list_for_workspace(workspace_id)?;
    let dup_ids = duplicate_ids_to_revoke(&entries);
    let dup_count = dup_ids.len();
    for id in dup_ids {
        let _ = memory.revoke(&id);
    }
    memory.reindex_workspace(workspace_id)?;
    memory.mark_consolidated(workspace_id)?;
    append_memory_ops(
        "consolidate",
        json!({ "workspace_id": workspace_id, "revoked_duplicates": dup_count }),
    );
    info!(workspace_id, "memory consolidate finished");
    Ok(())
}
