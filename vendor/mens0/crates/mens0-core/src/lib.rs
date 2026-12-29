//! 类人脑记忆领域逻辑（无 IO）。

mod admission;
mod belief;
mod consolidate;
mod coverage;
mod decay;
mod embed;
mod encode;
mod extract;
mod graph_index;
mod graph_recall;
mod hash;
mod recall;
mod recall_terms;
mod reconsolidation;
mod tokenize;

pub use admission::{
    is_runtime_noise, Admission, AdmissionPolicy, AdmissionRule, MemoryCandidate,
    RUNTIME_NOISE_MARKERS,
};
pub use belief::revise_belief;
pub use consolidate::{apply_temporal_decay, duplicate_semantic_ids_to_revoke};
pub use coverage::coverage_overlap_score;
pub use decay::{apply_decay, inhibit_superseded_chain};
pub use embed::{cosine, sparse_embed};
pub use encode::{evaluate_retain, EncodePolicy};
pub use extract::{extract_facts_from_turns, turns_contain_remember_tool};
pub use graph_index::{entities_from_text, EntityLabel};
pub use graph_recall::{entity_matches_query, merge_graph_semantic_ids, seed_entities_from_query, EntityQuery};
pub use hash::content_hash;
pub use recall::{plan_recall, plan_recall_with_graph, rank_by_embedding, RecallPolicy};
pub use recall_terms::episode_search;
pub use reconsolidation::{apply_reconsolidation_ops, recall_reinforcement_ops};
pub use tokenize::tokenize;
