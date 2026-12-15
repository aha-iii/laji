use serde::{Deserialize, Serialize};

use super::semantic::{MemoryProvenance, MemorySource};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetainSemanticRequest {
    pub workspace_id: String,
    pub content: String,
    pub source: MemorySource,
    pub confidence: Option<f32>,
    pub user_confirmed_inferred: bool,
    #[serde(default)]
    pub provenance: MemoryProvenance,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteOutcome {
    Appended { id: String },
    Duplicate { existing_id: String },
    Rejected { reason: String },
    Conflict { existing_id: String, reason: String },
    Deferred { defer_id: String },
}
