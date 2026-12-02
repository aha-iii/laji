use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{AgentResult, Tool, ToolProvider};

use crate::hub::McpHub;

/// MCP server 工具来源；与 [`McpHub::tools`] 同步，支持 namespace 热替换。
pub struct McpToolProvider {
    hub: Arc<McpHub>,
}

impl McpToolProvider {
    pub fn new(hub: Arc<McpHub>) -> Self {
        Self { hub }
    }

    pub fn hub(&self) -> &Arc<McpHub> {
        &self.hub
    }
}

#[async_trait]
impl ToolProvider for McpToolProvider {
    fn id(&self) -> &str {
        "mcp"
    }

    async fn tools(&self) -> AgentResult<Vec<Arc<dyn Tool>>> {
        Ok(self.hub.tools().await)
    }

    fn replace_namespace(&self, prefix: &str, tools: Vec<Arc<dyn Tool>>) -> AgentResult<()> {
        // 热更由 Hub 事件 + ToolRegistry::replace_namespace 处理；provider 层无状态。
        let _ = (prefix, tools);
        Ok(())
    }
}
