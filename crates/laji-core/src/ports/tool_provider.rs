//! **Port**：工具来源。Builtin / MCP / Index / 插件 command 均实现此 trait，
//! 由 runtime `HarnessRegistry` 在 daemon 启动时组装为 `ToolRegistry`。

use std::sync::Arc;

use async_trait::async_trait;

use crate::error::AgentResult;
use crate::ports::tool::Tool;

/// 工具来源：向 Harness 贡献零个或多个 [`Tool`] 实现。
#[async_trait]
pub trait ToolProvider: Send + Sync {
    /// 稳定 id：`builtin` | `mcp` | `index` | `plugin:<plugin.id>`。
    fn id(&self) -> &str;

    /// 本 provider 当前可用的工具列表。
    async fn tools(&self) -> AgentResult<Vec<Arc<dyn Tool>>>;

    /// MCP 热更时按 namespace 前缀替换；默认 None = 不支持 namespace 替换。
    fn replace_namespace(&self, _prefix: &str, _tools: Vec<Arc<dyn Tool>>) -> AgentResult<()> {
        Ok(())
    }
}

/// 按 preset 的 `tool_providers` 列表判断工具是否属于某 provider。
pub fn tool_matches_provider(tool_name: &str, provider_id: &str) -> bool {
    match provider_id {
        "builtin" => tool_name.starts_with("builtin:"),
        "mcp" => tool_name.starts_with("mcp:"),
        // 历史 provider：曾承载 `builtin:codebase_search` / `builtin:find_symbol`。
        // 代码索引下线后这两个工具已移除，此处保留 id 以免老 preset 报未知 provider，
        // 并映射到当前的检索入口 —— `builtin:grep`（ripgrep）。
        "index" => tool_name == "builtin:grep",
        "plugin" => tool_name.starts_with("plugin:"),
        id if id.starts_with("plugin:") => tool_name.starts_with(&format!("{id}:")),
        _ => false,
    }
}

/// 工具是否匹配 preset 配置的任一 provider；空列表 = 不过滤。
pub fn tool_matches_any_provider(tool_name: &str, providers: &[String]) -> bool {
    if providers.is_empty() {
        return true;
    }
    providers
        .iter()
        .any(|p| tool_matches_provider(tool_name, p.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_matching() {
        assert!(tool_matches_provider("builtin:read_file", "builtin"));
        assert!(!tool_matches_provider("mcp:x:y", "builtin"));
        assert!(tool_matches_provider("mcp:gh:search", "mcp"));
        assert!(tool_matches_provider(
            "plugin:com.example.demo:hello",
            "plugin:com.example.demo"
        ));
        // 已废弃的 index provider 映射到当前检索入口。
        assert!(tool_matches_provider("builtin:grep", "index"));
        assert!(!tool_matches_provider("builtin:codebase_search", "index"));
    }
}
