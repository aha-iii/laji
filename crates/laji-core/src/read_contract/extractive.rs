//! `read_file` 结果不做 extractive；无界工具仍可抽。

/// 与 `builtin:read_file` 工具名一致。
pub const READ_FILE_TOOL: &str = "builtin:read_file";

/// 该工具的回执是否跳过 extractive 选行（Evidence::Page）。
pub fn skip_extractive_read(tool_name: &str) -> bool {
    crate::evidence::skip_extractive_for_tool(tool_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_read_file_only() {
        assert!(skip_extractive_read(READ_FILE_TOOL));
        assert!(skip_extractive_read("read_file"));
        assert!(!skip_extractive_read("builtin:grep"));
        assert!(!skip_extractive_read("builtin:run_terminal"));
    }
}
