//! 专家（Expert）能力包：纯领域逻辑，无 filesystem / gRPC。
//!
//! - [`manifest`]：frontmatter 字段语义（含「省略 vs 显式空列表」）。
//! - [`capabilities`]：从专家包 + 父 Run 上下文合成 [`ResolvedExpertCapabilities`]。
//!
//! 装载与解析 `.md` 在 `laji-context::experts`；本 crate 只负责 **合成规则**，
//! 供主 Run（`CreateRun.expert`）与子 agent（`agent` 参数）共用。

mod capabilities;
mod manifest;

pub use capabilities::{
    resolve_expert_capabilities, validate_resolved_mcp, ParentExpertContext,
    ResolvedExpertCapabilities,
};
pub use manifest::{ExpertListField, ExpertManifestSnapshot, ExpertSkillFilter};
