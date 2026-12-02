//! 压缩时按 Kind 决定是否 extractive / head-tail prune。

use super::kind::{kind_of_tool, EvidenceKind};

/// Page 类 tool result 不做 extractive 选行。
pub fn skip_extractive_for_tool(tool_name: &str) -> bool {
    matches!(kind_of_tool(tool_name), EvidenceKind::Page)
}

/// 与 extractive 豁免一致：证据页不在热区外被 head/tail 撕掉。
pub fn skip_prune_for_tool(tool_name: &str) -> bool {
    skip_extractive_for_tool(tool_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_skips_extractive() {
        assert!(skip_extractive_for_tool("builtin:read_file"));
        assert!(skip_extractive_for_tool("builtin:read_tool_artifact"));
        assert!(!skip_extractive_for_tool("mcp:x:y"));
        assert!(!skip_extractive_for_tool("builtin:grep"));
    }
}
