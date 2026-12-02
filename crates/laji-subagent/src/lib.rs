//! Sub-agent 域逻辑：工具参数解析、Handoff 组装、结果格式化。
//!
//! Run 创建与 Loop 等待在 `laji-runtime`；本 crate 不含 IO。

mod format;
mod request;
mod spec;
pub mod worktree;

pub use format::{format_async_started, format_sync_outcome};
pub use request::{parse_spawn_request, ui_description};
pub use spec::{build_user_prompt, handoff_pack_from_request, truncate_description};
