//! Belief 修订 Port：规则默认；HTTP/LLM 可选。

use mens0_contract::{BeliefRevision, MemoryResult, SemanticEntry};

/// 写入前 belief 裁决（supersede / defer / fork）。
pub trait BeliefArbitrator: Send + Sync {
    fn arbitrate(
        &self,
        new_content: &str,
        active: &[SemanticEntry],
    ) -> MemoryResult<BeliefRevision>;
}
