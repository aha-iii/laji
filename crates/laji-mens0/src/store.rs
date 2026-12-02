//! [`MemoryStore`](laji_core::MemoryStore) → 内嵌 [`MemoryEngine`](mens0_service::MemoryEngine)。

use std::path::Path;
use std::sync::Arc;

use laji_core::ports::memory::{DeferDecision, DeferredMemory};
use laji_core::{
    append_memory_ops, append_memory_ops_for_session, memory::NOTE_MAX_BYTES, AgentError,
    AgentResult, MemoryEntry, MemorySection, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest,
    SessionEpisodeCommit, GLOBAL_WORKSPACE_ID,
};
use laji_memory::import_legacy_markdown;
use mens0_client::open_embedded;
use mens0_config::MemorySection as M0MemorySection;
use mens0_service::{format_inject_plan, MemoryEngine};
use serde_json::json;
use tracing::{debug, info};

use crate::convert::{
    commit_session, ingest_request, map_ingest_report, map_write_outcome, recall_cue,
    retain_request, semantic_to_entry,
};

/// Laji 内嵌 mens0；与独立 `mens0d` 共用 schema，数据文件默认 `mens0_db_path()`。
pub struct Mens0MemoryStore {
    engine: MemoryEngine,
}

impl Mens0MemoryStore {
    pub fn open(db_path: &Path, section: &MemorySection) -> AgentResult<Arc<Self>> {
        std::fs::create_dir_all(db_path.parent().unwrap_or_else(|| Path::new(".")))
            .map_err(|e| AgentError::Other(e.to_string()))?;
        let engine =
            open_embedded(db_path, map_config(section)).map_err(|e| AgentError::Store(e.0))?;
        Ok(Arc::new(Self { engine }))
    }

    pub fn engine(&self) -> &MemoryEngine {
        &self.engine
    }
}

fn map_config(s: &MemorySection) -> M0MemorySection {
    M0MemorySection {
        allow_inferred: s.allow_inferred,
        extract_user_facts: s.extract_user_facts,
        auto_digest: s.auto_digest,
        verified_threshold: s.verified_threshold,
        recall_min_effective_weight: 0.25,
        recall_top_k_semantic: s.recall_top_k,
        recall_top_k_episode: 4,
        recall_min_score: s.recall_min_score,
        recall_hybrid: true,
        recall_hybrid_vector_weight: 0.4,
        belief_mode: s.belief_mode.clone(),
        belief_arbitrate_url: s.belief_arbitrate_url.clone(),
        graph_recall_hops: s.graph_recall_hops,
        extract_mode: s.extract_mode.clone(),
        extract_http_url: s.extract_http_url.clone(),
        decay_half_life_days: 90.0,
        consolidate_min_sessions: s.consolidate_min_sessions,
        consolidate_interval_hours: s.consolidate_interval_hours,
        reconsolidation_on_recall: true,
        note_max_bytes: NOTE_MAX_BYTES,
        recall_embedding_url: s.recall_embedding_url.clone(),
        recall_embedding_model: s.recall_embedding_model.clone(),
        recall_embedding_api_key: s.recall_embedding_api_key.clone(),
        recall_embedding_pool: s.recall_embedding_pool.max(s.recall_top_k),
    }
}

impl MemoryStore for Mens0MemoryStore {
    fn list_deferred(&self, workspace_id: &str) -> AgentResult<Vec<DeferredMemory>> {
        let rows = self
            .engine
            .list_deferred_beliefs(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(rows
            .into_iter()
            .map(|d| DeferredMemory {
                id: d.id,
                workspace_id: d.workspace_id,
                candidate_content: d.candidate_content,
                conflicts_with_id: d.conflicts_with_id,
                reason: d.reason,
                created_at_ms: d.created_at_ms,
            })
            .collect())
    }

    fn resolve_deferred(&self, id: &str, decision: DeferDecision) -> AgentResult<bool> {
        let resolution = match decision {
            DeferDecision::Accept => mens0_contract::DeferResolution::Accept,
            DeferDecision::Dismiss => mens0_contract::DeferResolution::Dismiss,
        };
        let resolved = self
            .engine
            .resolve_deferred_belief(id, resolution)
            .map_err(|e| AgentError::Store(e.0))?;
        // 审计：裁决是「为什么这条最终进了长期记忆 / 为什么被丢弃」的唯一凭据，必须留痕。
        append_memory_ops(
            "defer_resolve",
            json!({
                "id": id,
                "decision": format!("{:?}", decision).to_lowercase(),
                "resolved": resolved,
            }),
        );
        Ok(resolved)
    }

    fn list_active(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
        let rows = self
            .engine
            .repo
            .list_semantic_active(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(rows.iter().map(semantic_to_entry).collect())
    }

    fn list_for_workspace(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
        let mut project = self.list_active(workspace_id)?;
        let global = self.list_active(GLOBAL_WORKSPACE_ID)?;
        project.extend(global);
        project.sort_by_key(|e| std::cmp::Reverse(e.created_at_ms));
        Ok(project)
    }

    fn get(&self, id: &str) -> AgentResult<Option<MemoryEntry>> {
        let row = self
            .engine
            .repo
            .get_semantic(id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(row.as_ref().map(semantic_to_entry))
    }

    fn write(&self, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
        let out = self
            .engine
            .retain_semantic(&retain_request(req))
            .map_err(|e| AgentError::Store(e.0))?;
        let mapped = map_write_outcome(out);
        let preview: String = req.content.chars().take(120).collect();
        append_memory_ops(
            "retain",
            json!({
                "workspace_id": req.workspace_id,
                "source": req.source.as_str(),
                "content_preview": preview,
                "outcome": format!("{:?}", mapped),
            }),
        );
        debug!(workspace = %req.workspace_id, "mens0 retain_semantic");
        Ok(mapped)
    }

    fn revoke(&self, id: &str) -> AgentResult<bool> {
        self.engine
            .revoke_semantic(id)
            .map_err(|e| AgentError::Store(e.0))
    }

    fn supersede(&self, old_id: &str, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
        if self.get(old_id)?.is_none() {
            return Ok(MemoryWriteOutcome::Rejected {
                reason: format!("memory id not found: {old_id}"),
            });
        }
        self.engine
            .revoke_semantic(old_id)
            .map_err(|e| AgentError::Store(e.0))?;
        self.write(req)
    }

    fn import_markdown_file(&self, workspace_id: &str, path: &Path) -> AgentResult<u32> {
        let notes = import_legacy_markdown(path)?;
        let mut count = 0u32;
        for note in notes {
            match self.write(&MemoryWriteRequest {
                workspace_id: workspace_id.to_string(),
                content: note,
                source: laji_core::MemorySource::UserConfirmed,
                confidence: Some(1.0),
                tool_name: None,
                tool_call_id: None,
                user_confirmed_inferred: false,
            })? {
                MemoryWriteOutcome::Appended { .. } => count += 1,
                MemoryWriteOutcome::Duplicate { .. } => {}
                // 导入的历史行相似度天然高，挂起概率不小：不计数、不报错，导入继续。
                MemoryWriteOutcome::Rejected { .. }
                | MemoryWriteOutcome::Conflict { .. }
                | MemoryWriteOutcome::Deferred { .. } => {}
            }
        }
        Ok(count)
    }

    fn export_markdown(&self, workspace_id: &str, path: &Path) -> AgentResult<()> {
        let entries = self.list_active(workspace_id)?;
        if entries.is_empty() {
            if path.exists() {
                std::fs::remove_file(path).map_err(|e| AgentError::Other(e.to_string()))?;
            }
            return Ok(());
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| AgentError::Other(e.to_string()))?;
        }
        let mut lines = String::new();
        for e in entries.iter().rev() {
            let date = chrono_ms_to_date(e.created_at_ms);
            lines.push_str(&format!("- [{date}] {}\n", e.content));
        }
        std::fs::write(path, lines).map_err(|e| AgentError::Other(e.to_string()))?;
        Ok(())
    }

    fn recall_for_workspace(
        &self,
        workspace_id: &str,
        query: &str,
        top_k: usize,
        min_score: f32,
    ) -> AgentResult<Vec<MemoryEntry>> {
        let _ = min_score;
        let plan = self
            .engine
            .recall(&recall_cue(workspace_id, query))
            .map_err(|e| AgentError::Store(e.0))?;
        let semantic_ids: Vec<String> = plan.semantic.iter().map(|e| e.id.clone()).collect();
        let episode_ids: Vec<String> = plan.episodes.iter().map(|e| e.id.clone()).collect();
        let skill_hints: Vec<String> = plan
            .skill_hints
            .iter()
            .map(|h| h.skill_id.clone())
            .collect();
        append_memory_ops(
            "recall",
            json!({
                "workspace_id": workspace_id,
                "query_preview": query.chars().take(200).collect::<String>(),
                "semantic_ids": semantic_ids,
                "episode_ids": episode_ids,
                "skill_hints": skill_hints,
                "semantic_count": plan.semantic.len(),
                "episode_count": plan.episodes.len(),
            }),
        );
        info!(
            workspace = %workspace_id,
            semantic = plan.semantic.len(),
            episodes = plan.episodes.len(),
            "mens0 recall"
        );
        Ok(plan
            .semantic
            .into_iter()
            .take(top_k.max(1))
            .map(|e| semantic_to_entry(&e))
            .collect())
    }

    fn reindex_workspace(&self, _workspace_id: &str) -> AgentResult<u32> {
        Ok(0)
    }

    fn last_extracted_event_seq(&self, workspace_id: &str) -> AgentResult<u64> {
        Ok(self
            .engine
            .repo
            .get_workspace_meta(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?
            .last_extract_event_seq)
    }

    fn set_last_extracted_event_seq(&self, workspace_id: &str, seq: u64) -> AgentResult<()> {
        self.engine
            .repo
            .set_last_extract_event_seq(workspace_id, seq)
            .map_err(|e| AgentError::Store(e.0))
    }

    fn consolidate_meta(&self, workspace_id: &str) -> AgentResult<(i64, u32)> {
        let m = self
            .engine
            .repo
            .get_workspace_meta(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok((m.last_consolidate_ms, m.sessions_since_consolidate))
    }

    fn mark_consolidated(&self, workspace_id: &str) -> AgentResult<()> {
        let _ = self
            .engine
            .consolidate_workspace(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(())
    }

    fn bump_consolidate_session_counter(&self, workspace_id: &str) -> AgentResult<u32> {
        self.engine
            .repo
            .bump_session_counter(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(self
            .engine
            .repo
            .get_workspace_meta(workspace_id)
            .map_err(|e| AgentError::Store(e.0))?
            .sessions_since_consolidate)
    }

    fn ingest_conversation(
        &self,
        workspace_id: &str,
        run_id: &str,
        messages: &[laji_core::ChatMessage],
        skip_if_remember_tool: bool,
    ) -> AgentResult<Option<laji_core::MemoryIngestReport>> {
        let req = ingest_request(workspace_id, run_id, messages, skip_if_remember_tool);
        let report = self
            .engine
            .ingest_conversation(&req)
            .map_err(|e| AgentError::Store(e.0))?;
        append_memory_ops_for_session(
            run_id,
            run_id,
            "extract",
            json!({
                "workspace_id": workspace_id,
                "backend": "mens0",
                "facts_extracted": report.facts_extracted,
                "facts_written": report.facts_written,
                "duplicates": report.duplicates,
                "rejected": report.rejected,
            }),
        );
        Ok(Some(map_ingest_report(report)))
    }

    fn format_recall_inject(
        &self,
        workspace_id: &str,
        user_prompt: &str,
        max_chars: usize,
    ) -> AgentResult<Option<String>> {
        let plan = self
            .engine
            .recall(&recall_cue(workspace_id, user_prompt))
            .map_err(|e| AgentError::Store(e.0))?;
        Ok(format_inject_plan(&plan, max_chars))
    }

    fn commit_session_episode(&self, req: &SessionEpisodeCommit) -> AgentResult<bool> {
        self.engine
            .commit_session(&commit_session(req))
            .map_err(|e| AgentError::Store(e.0))?;
        append_memory_ops_for_session(
            &req.session_root_run_id,
            &req.session_root_run_id,
            "commit_session",
            json!({
                "workspace_id": req.workspace_id,
                "title": req.title,
                "narrative_preview": req.narrative.chars().take(200).collect::<String>(),
                "digest_line": req.digest_line,
                "files_changed": req.files_changed,
            }),
        );
        info!(
            session_root = %req.session_root_run_id,
            title = %req.title,
            "mens0 commit_session"
        );
        Ok(true)
    }
}

fn chrono_ms_to_date(ms: i64) -> String {
    use chrono::{TimeZone, Utc};
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|t| t.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_config_keeps_conservative_defaults() {
        let cfg = map_config(&MemorySection::default());
        assert_eq!(cfg.belief_mode, "rules");
        assert_eq!(cfg.extract_mode, "rules");
        assert_eq!(cfg.graph_recall_hops, 2);
        assert!(cfg.belief_arbitrate_url.is_empty());
        assert!(cfg.extract_http_url.is_empty());
    }

    #[test]
    fn map_config_forwards_belief_and_graph_settings() {
        let section = MemorySection {
            belief_mode: "http".into(),
            belief_arbitrate_url: "http://127.0.0.1:8317/arbitrate".into(),
            graph_recall_hops: 0,
            extract_mode: "both".into(),
            extract_http_url: "http://127.0.0.1:8317/extract".into(),
            ..MemorySection::default()
        };
        let cfg = map_config(&section);
        assert_eq!(cfg.belief_mode, "http");
        assert_eq!(cfg.belief_arbitrate_url, "http://127.0.0.1:8317/arbitrate");
        assert_eq!(cfg.graph_recall_hops, 0);
        assert_eq!(cfg.extract_mode, "both");
        assert_eq!(cfg.extract_http_url, "http://127.0.0.1:8317/extract");
    }
}
