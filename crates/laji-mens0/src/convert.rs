use laji_core::{
    ChatMessage, MemoryEntry, MemoryIngestReport, MemorySource as LajiSource, MemoryWriteOutcome,
    MemoryWriteRequest, Role, SessionCoverageRef, SessionEpisodeCommit,
};
use mens0_contract::{
    CommitSessionRequest, ConversationTurn, CoverageRef, IngestConversationReport,
    IngestConversationRequest, MemorySource as M0Source, RecallCue, RetainSemanticRequest,
    MemoryProvenance, SemanticEntry, WriteOutcome,
};

pub fn to_m0_source(s: LajiSource) -> M0Source {
    match s {
        LajiSource::UserConfirmed => M0Source::UserConfirmed,
        LajiSource::UserSaid => M0Source::UserSaid,
        LajiSource::ToolResult => M0Source::ToolResult,
        LajiSource::SessionDigest => M0Source::SessionDigest,
        LajiSource::Inferred => M0Source::Inferred,
        LajiSource::Reconsolidation => M0Source::Reconsolidation,
    }
}

pub fn to_laji_source(s: M0Source) -> LajiSource {
    match s {
        M0Source::UserConfirmed => LajiSource::UserConfirmed,
        M0Source::UserSaid => LajiSource::UserSaid,
        M0Source::ToolResult => LajiSource::ToolResult,
        M0Source::SessionDigest => LajiSource::SessionDigest,
        M0Source::Inferred => LajiSource::Inferred,
        M0Source::Reconsolidation => LajiSource::Reconsolidation,
    }
}

pub fn semantic_to_entry(e: &SemanticEntry) -> MemoryEntry {
    MemoryEntry {
        id: e.id.clone(),
        workspace_id: e.workspace_id.clone(),
        content: e.content.clone(),
        source: to_laji_source(e.source),
        confidence: e.confidence,
        created_at_ms: e.created_at_ms,
        supersedes: e.supersedes.clone(),
        revoked: e.revoked,
        tool_name: e.provenance.tool_name.clone(),
        tool_call_id: e.provenance.tool_call_id.clone(),
    }
}

pub fn retain_request(req: &MemoryWriteRequest) -> RetainSemanticRequest {
    RetainSemanticRequest {
        workspace_id: req.workspace_id.clone(),
        content: req.content.clone(),
        source: to_m0_source(req.source),
        confidence: req.confidence,
        user_confirmed_inferred: req.user_confirmed_inferred,
        provenance: MemoryProvenance {
            tool_name: req.tool_name.clone(),
            tool_call_id: req.tool_call_id.clone(),
        },
    }
}

pub fn map_write_outcome(o: WriteOutcome) -> MemoryWriteOutcome {
    match o {
        WriteOutcome::Appended { id } => MemoryWriteOutcome::Appended { id },
        WriteOutcome::Duplicate { existing_id } => MemoryWriteOutcome::Duplicate { existing_id },
        WriteOutcome::Rejected { reason } => MemoryWriteOutcome::Rejected { reason },
        WriteOutcome::Conflict {
            existing_id,
            reason,
        } => MemoryWriteOutcome::Conflict {
            existing_id,
            reason,
        },
        WriteOutcome::Deferred { defer_id } => MemoryWriteOutcome::Deferred {
            reason: format!(
                "belief deferred ({defer_id}): 与已有条目相似/冲突，已登记待裁决但未落库；\
                 要立刻生效请用 builtin:correct_memory 覆盖最相近的那条"
            ),
        },
    }
}

pub fn recall_cue(workspace_id: &str, user_prompt: &str) -> RecallCue {
    RecallCue {
        workspace_id: workspace_id.to_string(),
        user_prompt: user_prompt.to_string(),
        active_coverage: vec![],
    }
}

pub(crate) fn map_coverage(c: &SessionCoverageRef) -> CoverageRef {
    CoverageRef {
        path: c.path.clone(),
        start_line: c.start_line,
        end_line: c.end_line,
    }
}

pub fn messages_to_turns(messages: &[ChatMessage]) -> Vec<ConversationTurn> {
    messages
        .iter()
        .map(|m| {
            let tool_names = m
                .tool_calls
                .as_ref()
                .map(|tcs| tcs.iter().map(|tc| tc.name.clone()).collect())
                .unwrap_or_default();
            ConversationTurn {
                role: role_to_str(&m.role).to_string(),
                content: m.content.clone(),
                tool_names,
            }
        })
        .collect()
}

fn role_to_str(r: &Role) -> &'static str {
    match r {
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::System => "system",
        Role::Tool => "tool",
    }
}

pub fn map_ingest_report(r: IngestConversationReport) -> MemoryIngestReport {
    MemoryIngestReport {
        facts_extracted: r.facts_extracted,
        facts_written: r.facts_written,
        duplicates: r.duplicates,
        rejected: r.rejected,
    }
}

pub fn ingest_request(
    workspace_id: &str,
    run_id: &str,
    messages: &[ChatMessage],
    skip_if_remember_tool: bool,
) -> IngestConversationRequest {
    IngestConversationRequest {
        workspace_id: workspace_id.to_string(),
        run_id: run_id.to_string(),
        skip_if_remember_tool,
        turns: messages_to_turns(messages),
    }
}

pub fn commit_session(req: &SessionEpisodeCommit) -> CommitSessionRequest {
    CommitSessionRequest {
        workspace_id: req.workspace_id.clone(),
        session_root_run_id: req.session_root_run_id.clone(),
        title: req.title.clone(),
        narrative: req.narrative.clone(),
        coverage: req.coverage.iter().map(map_coverage).collect(),
        files_changed: req.files_changed.clone(),
        outcome_excerpt: req.outcome_excerpt.clone(),
        digest_line: req.digest_line.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mens0_contract::WriteOutcome;

    /// 挂起 ≠ 拒绝：映射成 `Rejected` 会让模型把它当内容不合规，反复重试或绕道
    /// （现场 2026-10-08：`builtin:remember` 两次被挂起，模型去撞 `.laji/rules`）。
    #[test]
    fn deferred_is_not_mapped_to_rejected() {
        let mapped = map_write_outcome(WriteOutcome::Deferred {
            defer_id: "defer-1".into(),
        });
        match mapped {
            MemoryWriteOutcome::Deferred { reason } => {
                assert!(
                    reason.contains("defer-1"),
                    "reason 要能回查延迟行: {reason}"
                );
                assert!(
                    reason.contains("correct_memory"),
                    "reason 必须给出下一步，否则模型只能猜: {reason}"
                );
            }
            other => panic!("Deferred 不应映射为 {other:?}"),
        }
    }
}
