//! 写入管线：encode → belief → persist（P2 接 `MemoryWriteHook`）。

use mens0_contract::{BeliefAction, MemorySource, RetainSemanticRequest, WriteOutcome};
use mens0_core::{evaluate_retain, EncodePolicy};
use mens0_ports::{BeliefArbitrator, MemoryRepository};
use uuid::Uuid;

pub struct WritePipeline<'a> {
    pub repo: &'a dyn MemoryRepository,
    pub encode: EncodePolicy,
    pub belief: &'a dyn BeliefArbitrator,
}

impl WritePipeline<'_> {
    pub fn retain_semantic(
        &self,
        req: &RetainSemanticRequest,
    ) -> mens0_contract::MemoryResult<WriteOutcome> {
        let confidence = match evaluate_retain(req, &self.encode) {
            Ok(c) => c,
            Err(o) => return Ok(o),
        };
        let content = req.content.trim().to_string();
        let active: Vec<_> = self.repo.list_semantic_active(&req.workspace_id)?
            .into_iter()
            .filter(|entry| entry.workspace_id == req.workspace_id)
            .collect();
        let revision = self.belief.arbitrate(&content, &active)?;
        let target = revision.existing_id.as_deref()
            .and_then(|id| active.iter().find(|entry| entry.id == id));
        if revision.action == BeliefAction::Reinforce {
            if let Some(entry) = target {
                return Ok(WriteOutcome::Duplicate { existing_id: entry.id.clone() });
            }
        }
        let protects_confirmed = target.is_some_and(|entry| {
            entry.source == MemorySource::UserConfirmed && req.source != MemorySource::UserConfirmed
        });
        if revision.action == BeliefAction::Supersede && !protects_confirmed {
            if let Some(entry) = target {
                return self.replace_semantic(&entry.id, req);
            }
        }
        if revision.action == BeliefAction::Defer || protects_confirmed {
            let defer_id = Uuid::new_v4().to_string();
            let defer_id = self.repo.insert_belief_defer(
                &defer_id,
                &req.workspace_id,
                &content,
                target.map(|entry| entry.id.as_str()),
                &revision.reason,
                &req.provenance,
            )?;
            return Ok(WriteOutcome::Deferred { defer_id });
        }
        let outcome = self.repo.retain_semantic(req, confidence)?;
        if let WriteOutcome::Appended { ref id } = outcome {
            let _ = self
                .repo
                .index_semantic_graph(&req.workspace_id, id, &content);
        }
        Ok(outcome)
    }

    pub fn replace_semantic(
        &self,
        old_id: &str,
        req: &RetainSemanticRequest,
    ) -> mens0_contract::MemoryResult<WriteOutcome> {
        let confidence = match evaluate_retain(req, &self.encode) {
            Ok(confidence) => confidence,
            Err(outcome) => return Ok(outcome),
        };
        let content = req.content.trim();
        let outcome = self.repo.replace_semantic(old_id, req, confidence)?;
        if let WriteOutcome::Appended { ref id } = outcome {
            let _ = self.repo.index_semantic_graph(&req.workspace_id, id, content);
        }
        Ok(outcome)
    }
}
