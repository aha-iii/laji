//! 工作区信息入模分类（Evidence Plane）。
//!
//! Kind / Retention / Side spill 契约；Page 细则见 [`crate::read_contract`]。

mod bound;
mod channel;
mod kind;
mod retention;
pub mod side_bound;
pub mod side_harness;
pub mod side_spill;

pub use bound::{
    LOCATE_DEFAULT_MAX_ENTRIES, SEARCH_DEFAULT_MAX_RESULTS, SEARCH_HARD_CAP_MAX_RESULTS,
};

pub use crate::workspace_agent::is_tool_results_artifact_rel_path;
pub use channel::{is_side_channel_bypass, is_tool_results_source_dump};
pub use kind::kind_of_tool;
pub use kind::EvidenceKind;
pub use retention::{skip_extractive_for_tool, skip_prune_for_tool};
pub use side_bound::SideSpillLimits;
pub use side_harness::{
    read_tool_artifact_path_from_args, side_harness_origin_label,
    spill_artifact_rel_path_from_reference, spill_call_id_from_artifact_rel_path,
    spill_total_bytes_from_reference,
};
pub use side_spill::{
    format_spill_body, format_spill_reference, spill_relative_path, READ_TOOL_ARTIFACT,
    SPILL_ARTIFACT_EXT, TOOL_RESULTS_SUBDIR,
};
