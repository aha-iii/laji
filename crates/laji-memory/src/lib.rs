//! Memory V2/V3 领域逻辑：写入门控、recall 注入、extract/consolidate、markdown 导入。

mod admission;
mod cleanup;
mod conflict;
mod consolidate;
mod extract;
mod extract_config;
mod format;
mod import;
mod policy;
mod profile;
mod profile_induction;
mod recall;
mod secret;
mod tokenize;
mod write_gate;

pub use admission::{Admission, AdmissionPolicy, AdmissionRule, CandidateKind, MemoryCandidate};
pub use cleanup::{digest_title, plan_cleanup, CleanupItem, CleanupPlan, CleanupVerdict};
pub use conflict::detect_conflict;
pub use consolidate::{duplicate_ids_to_revoke, should_consolidate};
pub use extract::{extract_candidates, messages_contain_remember_tool};
pub use extract_config::FactExtractConfig;
pub use format::{format_fact, format_for_context};
pub use import::{import_legacy_markdown, parse_markdown_line};
pub use policy::MemoryPolicy;
pub use profile::{plan_profile, ProfileItem, ProfilePlan, ProfileVerdict};
pub use profile_induction::{
    build_material, candidate_key, classify, induction_prompt, is_probable_successor,
    normalize_content, parse_candidates, same_candidate, token_overlap, truncate_chars,
    vet_candidates, write_intent, InducedCandidate, InductionError, InductionKind,
    InductionMaterial, InductionScope, InductionThresholds, Lane, MaterialOutcome, ParseOutcome,
    RejectedCandidate, RememberedFactInput, SessionSummaryInput, WriteIntent, AUTO_PROMOTE_WEIGHT,
    GLOBAL_NAMESPACE, TENTATIVE_WEIGHT,
};
pub use recall::{format_plan, plan_injection, MemoryInjectionPlan};
pub use tokenize::tokenize;
pub use write_gate::{evaluate_write, pre_write_check, WriteGateConfig};
