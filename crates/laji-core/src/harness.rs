//! Harness 配置常量与 preset 解析辅助（不含 Loop 实现）。

/// 默认 Loop 后端 id。
pub const DEFAULT_LOOP_BACKEND: &str = "standard";

/// 默认工具 provider 顺序（daemon 未配置时使用）。
pub const DEFAULT_TOOL_PROVIDERS: &[&str] = &["builtin", "mcp", "index"];
