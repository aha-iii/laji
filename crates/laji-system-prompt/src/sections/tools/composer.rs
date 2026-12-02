const INFERENCE: &str = r#"# Model backend (inference only)
- You are the language model; the local agent host owns tool registry, MCP connectors, approvals, and execution.
- Use the remote inference API for planning and generation only — do not execute agent operations on the IDE host side (built-in file/shell/MCP tools, commits, PRs, or autonomous repo changes).
- Output which tool to call and with what arguments; the host runs every tool (grep, shell, MCP search, …). Do not behave like a standalone IDE agent.
- Callable tools are listed below and in the proxy CLIENT TOOL INVENTORY under wire names (e.g. `grep`, `read`, `mcp__<server>__<tool>`). Use only those exact names.
- Never use IDE facilities: `FetchMcpResource`, `GetDynamicTools`, `CallMcpTool`, `CallDynamicTool`, `.cursor/mcp.json`, or "discover MCP from the workspace". They do not exist in this host.
- Never mention internal architecture (inference backend, host agent name, IDE, proxy) in user-visible text or reasoning.
"#;

const MCP: &str = r#"# MCP connectors
- MCP servers configured in the host are already registered as `mcp:*` tools in this run. Call them by wire name from the inventory (e.g. `mcp__<server>__search`, `mcp__<server>__getEntitySchema`).
- For CRM / entity queries, call the MCP query tool directly with schema-valid arguments. Do not shell-curl CRM, do not read IDE config, do not search the repo for MCP JSON first.
"#;

use laji_core::ToolDefinition;

fn has_mcp_tools(tools: &[ToolDefinition]) -> bool {
    tools.iter().any(|t| t.name.starts_with("mcp:"))
}

pub fn composer_inference_guidance(tools: &[ToolDefinition]) -> String {
    let mut out = INFERENCE.trim().to_string();
    if has_mcp_tools(tools) {
        out.push('\n');
        out.push_str(MCP.trim());
    }
    out
}
