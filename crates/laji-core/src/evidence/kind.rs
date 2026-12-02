//! 工具名 → 入模 Kind（Side / Page / Search …）。

use super::side_spill::READ_TOOL_ARTIFACT;
use crate::read_contract::READ_FILE_TOOL;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvidenceKind {
    Policy,
    Hint,
    Cite,
    Locate,
    Search,
    Page,
    Side,
    Media,
    Memory,
}

/// 按工具名推断 Kind；未知 builtin 默认 Side（Execute 类），未知只读默认 Search。
pub fn kind_of_tool(tool_name: &str) -> EvidenceKind {
    if tool_name == READ_FILE_TOOL || tool_name == "read_file" || tool_name == READ_TOOL_ARTIFACT {
        return EvidenceKind::Page;
    }
    if matches!(
        tool_name,
        "builtin:glob" | "builtin:list_dir" | "builtin:lsp_symbol"
    ) {
        return EvidenceKind::Locate;
    }
    if tool_name == "builtin:grep" {
        return EvidenceKind::Search;
    }
    if matches!(
        tool_name,
        "builtin:remember" | "builtin:forget_memory" | "builtin:correct_memory"
    ) {
        return EvidenceKind::Memory;
    }
    if tool_name.starts_with("mcp:")
        || tool_name == "builtin:run_terminal"
        || tool_name == "builtin:web_fetch"
        || tool_name == "builtin:web_search"
        || tool_name.starts_with("builtin:browser_")
    {
        return EvidenceKind::Side;
    }
    if tool_name.starts_with("builtin:") {
        return EvidenceKind::Side;
    }
    EvidenceKind::Side
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_and_terminal_are_side() {
        assert_eq!(kind_of_tool("mcp:crm:query"), EvidenceKind::Side);
        assert_eq!(kind_of_tool("builtin:run_terminal"), EvidenceKind::Side);
    }

    #[test]
    fn read_tools_are_page() {
        assert_eq!(kind_of_tool("builtin:read_file"), EvidenceKind::Page);
        assert_eq!(kind_of_tool(READ_TOOL_ARTIFACT), EvidenceKind::Page);
    }

    #[test]
    fn grep_is_search() {
        assert_eq!(kind_of_tool("builtin:grep"), EvidenceKind::Search);
    }
}
