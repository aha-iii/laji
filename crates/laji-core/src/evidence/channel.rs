//! Side 通道守卫：禁止读源后 dump 到暂存路径再当 Page 读。

use crate::read_contract::is_scratch_dump;

/// 读工作区源码并写入 tool-results（绕过 Page / spill 恢复）。
pub fn is_tool_results_source_dump(command: &str) -> bool {
    if !has_read_source(command) {
        return false;
    }
    dest_paths(command)
        .into_iter()
        .any(|p| path_under_tool_results(&p))
}

/// scratch / tmp 旁路，或向 tool-results 复制读源。
pub fn is_side_channel_bypass(command: &str) -> bool {
    is_scratch_dump(command) || is_tool_results_source_dump(command)
}

fn path_under_tool_results(path: &str) -> bool {
    crate::workspace_agent::is_tool_results_artifact_rel_path(path)
}

fn has_read_source(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("readalltext")
        || lower.contains("readalllines")
        || lower.contains("get-content")
        || lower.contains("getfiles")
        || lower.contains(" type ")
        || lower.starts_with("type ")
        || lower.contains(" cat ")
        || lower.starts_with("cat ")
}

fn dest_paths(cmd: &str) -> Vec<String> {
    crate::read_contract::dest_paths_for_guard(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_read_into_tool_results() {
        assert!(is_tool_results_source_dump(
            "Get-Content src/foo.rs | Set-Content .laji/tool-results/x/y.txt"
        ));
    }

    #[test]
    fn scratch_still_bypass() {
        assert!(is_side_channel_bypass(
            "Get-Content a.cs | Out-File .scratch-x.txt"
        ));
    }
}
