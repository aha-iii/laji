//! 工具面解析（legacy re-export）：实现已迁至 [`crate::run_capabilities`]。

pub use crate::run_capabilities::{resolve_run_tools, ResolveRunToolsInput};

/// 兼容旧调用点；新代码请用 [`resolve_run_tools`]。
#[deprecated(note = "use resolve_run_tools(ResolveRunToolsInput)")]
pub fn apply_tool_surface(
    surface: laji_core::ToolSurface,
    code_filtered: laji_tools::ToolRegistry,
    mcp_servers: &[String],
    chat_cfg: &laji_core::ChatSurfaceSection,
) -> laji_tools::ToolRegistry {
    use laji_core::{ApprovalMode, ContextInjectionMode};

    resolve_run_tools(ResolveRunToolsInput {
        snapshot: code_filtered,
        approval_mode: ApprovalMode::Ask,
        tool_surface: surface,
        plan_mode: false,
        auto_mode: false,
        inline_mode: false,
        injection_mode: ContextInjectionMode::Lazy,
        preset: None,
        mcp_servers: mcp_servers.to_vec(),
        chat_surface: chat_cfg.clone(),
        tools: laji_core::ToolsSection::default(),
        hints: laji_core::HintDecisions::default(),
        can_spawn: true,
        tool_allowlist: None,
        mcp_disabled: false,
        unattended_scheduled: false,
    })
}
