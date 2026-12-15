//! Validate the optional digest before atomically committing the session.

use mens0_contract::{CommitSessionRequest, MemorySource, RetainSemanticRequest};
use mens0_core::{evaluate_retain, EncodePolicy};
use mens0_ports::MemoryRepository;

pub struct SessionPipeline<'a> {
    pub repo: &'a dyn MemoryRepository,
    pub encode: EncodePolicy,
}

impl SessionPipeline<'_> {
    pub fn commit_session(
        &self,
        req: &CommitSessionRequest,
        observed_at_ms: Option<i64>,
    ) -> mens0_contract::MemoryResult<String> {
        let digest = req.digest_line.as_deref().and_then(|line| {
            let write = RetainSemanticRequest {
                workspace_id: req.workspace_id.clone(),
                content: line.trim().to_owned(),
                source: MemorySource::SessionDigest,
                confidence: None,
                user_confirmed_inferred: false,
                provenance: Default::default(),
            };
            evaluate_retain(&write, &self.encode).ok().map(|confidence| (line.trim(), confidence))
        });
        self.repo.commit_episode(req, digest, observed_at_ms)
    }
}
