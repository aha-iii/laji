//! # laji-edit
//!
//! 编辑管线：多文件 **PatchSet 事务**、hunk **模糊匹配回退**、**unified diff 预览**、
//! **checkpoint 回滚**。只依赖 `laji-core`（Port 与路径边界）与 `similar`。
//!
//! ## 模块
//!
//! - [`patchset`] — `PatchSet { ops }` → `plan`（内存校验，逐条错误）→ `apply`
//!   （先快照到当前 Run 的 checkpoint，再「临时文件 + rename」原子写，失败回滚）
//! - [`fuzzy`] — 精确 → 忽略行尾空白 → 统一缩进差 → 相似度 ≥ 0.9 的唯一窗口
//! - [`diff`] — 单文件 / 多文件 unified diff（行数与字节上限）
//! - [`restore`] — 把 checkpoint 写回工作区；回滚前先建 undo checkpoint
//!
//! ## 与 Loop 的约定
//!
//! `apply` 通过 `laji_core::current_run()` 读取 task-local 的 `RunContext`：
//! 有则快照 + 上报 `FileChange`，无则只写文件。工具层不需要知道 checkpoint 的存在。
//!
//! ## 依赖禁令
//!
//! 本 crate 不得依赖 `runtime` / `tools` / `store` / `protocol`（CI `check-crate-deps.sh` 校验）。

pub mod diff;
mod fs_util;
pub mod fuzzy;
pub mod patchset;
pub mod restore;

pub use fuzzy::{MatchStrategy, MAX_SIMILARITY_LINES, SIMILARITY_THRESHOLD};
pub use patchset::{
    apply, Applied, AppliedFile, ApplyError, EditError, FileOp, Hunk, OpError, PatchSet, PlanError,
    Planned, PlannedFile,
};
pub use restore::{restore_checkpoint, RestoreReport, RestoreStatus, RestoredFile};
