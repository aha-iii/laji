use std::sync::Arc;

use laji_core::{AgentResult, ToolProvider};

use crate::ToolRegistry;

/// 按 provider 顺序合并工具并注册到空 registry；同名后者覆盖前者。
pub async fn assemble_tool_registry(
    providers: &[Arc<dyn ToolProvider>],
) -> AgentResult<ToolRegistry> {
    let mut registry = ToolRegistry::empty();
    for provider in providers {
        for tool in provider.tools().await? {
            registry.register(tool);
        }
    }
    Ok(registry)
}
