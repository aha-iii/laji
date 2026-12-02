use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{
    ReadPageLimits, ShellGuardSection, Tool, ToolProvider, ToolsSection, WindowsShell,
};

/// 编译期 builtin 工具集。
pub struct BuiltinToolProvider {
    windows_shell: WindowsShell,
    shell_guard: ShellGuardSection,
    tools_cfg: ToolsSection,
    read_limits: ReadPageLimits,
}

impl BuiltinToolProvider {
    pub fn new(windows_shell: WindowsShell) -> Self {
        Self::with_shell_guard(windows_shell, ShellGuardSection::default())
    }

    pub fn with_shell_guard(windows_shell: WindowsShell, shell_guard: ShellGuardSection) -> Self {
        Self {
            windows_shell,
            shell_guard,
            tools_cfg: ToolsSection::default(),
            read_limits: ReadPageLimits::default(),
        }
    }

    pub fn with_tools_config(
        windows_shell: WindowsShell,
        shell_guard: ShellGuardSection,
        tools_cfg: ToolsSection,
    ) -> Self {
        Self {
            windows_shell,
            shell_guard,
            tools_cfg,
            read_limits: ReadPageLimits::default(),
        }
    }

    pub fn with_read_limits(mut self, limits: ReadPageLimits) -> Self {
        self.read_limits = limits;
        self
    }
}

#[async_trait]
impl ToolProvider for BuiltinToolProvider {
    fn id(&self) -> &str {
        "builtin"
    }

    async fn tools(&self) -> laji_core::AgentResult<Vec<Arc<dyn Tool>>> {
        Ok(super::super::registry::builtin_tool_arcs(
            self.windows_shell,
            &self.shell_guard,
            &self.tools_cfg,
            self.read_limits,
        ))
    }
}
