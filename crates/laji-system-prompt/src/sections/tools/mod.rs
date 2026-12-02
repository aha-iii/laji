pub mod composer;
pub mod file_io;
pub mod index;
pub mod intent;
pub mod mcp_config;
pub mod memory;
pub mod meta;
pub mod spawn;
pub mod todos;

pub use composer::composer_inference_guidance;
pub use file_io::{file_io_section, FILE_IO};
pub use index::WORKSPACE_CAPABILITIES;
pub use intent::TOOL_INTENT;
pub use mcp_config::mcp_config_guidance;
pub use memory::MEMORY;
pub use meta::META;
pub use spawn::SPAWN;
pub use todos::{TODOS_AUTO, TODOS_FULL};

use laji_core::ToolDefinition;

/// Inventory of registered tools (full injection mode only).
pub fn tool_inventory(tools: &[ToolDefinition]) -> String {
    let mut s = String::from("# Available tools\n");
    for t in tools {
        let kind = match t.kind {
            laji_core::ToolKind::ReadOnly => "read-only",
            laji_core::ToolKind::Write => "writes files",
            laji_core::ToolKind::Execute => "executes commands",
        };
        s.push_str(&format!("- `{}` ({kind})\n", t.name));
    }
    s.trim_end().to_string()
}
