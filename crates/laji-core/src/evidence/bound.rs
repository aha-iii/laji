//! 各 Kind 的 Bound 声明（工具层执行；非 prompt 建议）。

/// Search（`grep`）默认最大命中行数。
pub const SEARCH_DEFAULT_MAX_RESULTS: u32 = 50;

/// Search 硬顶（与 `laji-tools::limits::HARD_CAP_MAX_RESULTS` 对齐）。
pub const SEARCH_HARD_CAP_MAX_RESULTS: u32 = 200;

/// Locate（`glob` / `list_dir`）默认条目上限（各工具自管时可引用）。
pub const LOCATE_DEFAULT_MAX_ENTRIES: u32 = 200;
