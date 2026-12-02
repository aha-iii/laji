//! Read Contract：`read_file` 的领域规则（无 IO、非 Port）。
//!
//! 四款：[`page`] 一次一页、[`coverage`] 会话覆盖并集、[`dump`] 通道谓词、
//! [`extractive`] 取证页不做抽行。SSOT：`docs/superpowers/specs/2026-09-28-laji-read-contract-design.md`；
//! 入模 Kind 见 [`crate::evidence`]（Evidence::Page）。
//! `laji-tools` / `laji-runtime` 只接线，不在本模块外重写裁决。

mod coverage;
mod dump;
mod extractive;
mod page;

pub use coverage::{plan_read, CoveragePlan, CoverageSet};
pub use dump::{dest_paths_for_guard, is_scratch_dump};
pub use extractive::{skip_extractive_read, READ_FILE_TOOL};
pub use page::{
    apply_char_budget, fact_footer, resolve_line_window, LineWindow, PageRequest, PageVerdict,
    ReadPageLimits, DEFAULT_READ_LIMIT, DEFAULT_READ_MAX_CHARS_PER_PATH, DEFAULT_READ_MIN_LIMIT,
    DEFAULT_READ_PAGE_MAX_CHARS, HARD_CAP_READ_LINES,
};
