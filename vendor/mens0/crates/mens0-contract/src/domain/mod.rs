//! 领域类型：语义 / 情景 / 程序性 / 召回 / 写入 / 再巩固。

mod belief;
mod coverage;
mod embedding;
mod episode;
mod graph;
mod ingest;
mod procedural;
mod recall;
mod reconsolidation;
mod semantic;
mod session;
mod workspace_meta;
mod write;

pub use belief::{BeliefAction, BeliefRevision, DeferResolution, DeferredBelief};
pub use coverage::CoverageRef;
pub use embedding::CachedEmbedding;
pub use episode::Episode;
pub use graph::{EntityKind, MemoryEntity};
pub use ingest::{ConversationTurn, IngestConversationReport, IngestConversationRequest};
pub use procedural::ProceduralTrace;
pub use recall::{EpisodeSearch, RecallCue, RecallPlan, SkillHint};
pub use reconsolidation::{ReconsolidationOp, ReconsolidationOpKind};
pub use semantic::{MemoryProvenance, MemorySource, SemanticEntry, GLOBAL_WORKSPACE_ID};
pub use session::CommitSessionRequest;
pub use workspace_meta::WorkspaceMeta;
pub use write::{RetainSemanticRequest, WriteOutcome};
