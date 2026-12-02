//! 让模型能通过写文件增删 MCP 连接器：桌面端监听 `mcp-custom.json`，变更后同步 `config.toml` 并热加载 daemon。

const MCP_CONFIG: &str = r#"# Managing MCP servers
- To add, change, or remove an MCP server for this host, edit `{path}` with the file tools. Format is Cursor `mcp.json`: `{"mcpServers": {"<name>": {"url": "https://…/mcp", "headers": {…}}}}` for HTTP, or `{"command": "…", "args": […], "env": {…}}` for stdio. `"disabled": true` keeps an entry without loading it.
- Read the file first and preserve the other entries; create it with a single `mcpServers` object if it does not exist. Names must match `[A-Za-z0-9_-]+`.
- The desktop app applies the change within about a second and posts a notice; the new tools (`mcp__<name>__*`) are available from the user's next message. Tell the user that instead of asking them to restart.
- Do not edit `config.toml` `[[mcp.servers]]` directly, and do not write `.cursor/mcp.json` — this host does not read it.
"#;

/// Inject MCP admin guidance only when the custom file already exists or the user is configuring MCP.
pub fn should_inject_mcp_config_guidance(
    mcp_custom_path: &std::path::Path,
    user_prompt: &str,
) -> bool {
    if mcp_custom_path.exists() {
        return true;
    }
    let lower = user_prompt.to_lowercase();
    if lower.contains("mcp-custom.json") || lower.contains("mcpservers") {
        return true;
    }
    if !lower.contains("mcp") {
        return false;
    }
    lower.contains("config")
        || lower.contains("server")
        || lower.contains("connector")
        || lower.contains("连接器")
        || lower.contains("添加")
        || lower.contains("add ")
        || lower.contains("remove ")
        || lower.contains("删除")
}

/// 需要写文件工具才注入；`mcp_custom_path` 为桌面端监听的 `<config_dir>/mcp-custom.json`。
pub fn mcp_config_guidance(mcp_custom_path: &std::path::Path) -> String {
    MCP_CONFIG
        .trim()
        .replace("{path}", &mcp_custom_path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substitutes_path() {
        let s = mcp_config_guidance(std::path::Path::new("/tmp/laji/mcp-custom.json"));
        assert!(s.contains("`/tmp/laji/mcp-custom.json`"));
        assert!(!s.contains("{path}"));
    }

    #[test]
    fn inject_when_file_exists_or_user_configures_mcp() {
        let p = std::path::Path::new("/nonexistent/mcp-custom.json");
        assert!(!should_inject_mcp_config_guidance(p, "fix the login bug"));
        assert!(should_inject_mcp_config_guidance(
            p,
            "add an MCP server for postgres"
        ));
        assert!(should_inject_mcp_config_guidance(p, "帮我配置 MCP 连接器"));
    }
}
