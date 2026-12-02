//! 工作区内的 Laji Agent 专用目录（不进索引 / glob；与业务源码分离）。

/// 当前 SSOT：`<workspace>/.laji/…`
pub const DIR: &str = ".laji";

/// 旧版目录名；仍允许 `read_tool_artifact` 等读取已有落盘文件。
pub const LEGACY_DIR: &str = ".nerve";

pub const TOOL_RESULTS_SUBDIR: &str = ".laji/tool-results";
pub const LEGACY_TOOL_RESULTS_SUBDIR: &str = ".nerve/tool-results";

/// workspace 相对路径是否指向 Side spill artifact（含旧 `.nerve` 路径）。
pub fn is_tool_results_artifact_rel_path(rel: &str) -> bool {
    let norm = rel.trim().replace('\\', "/");
    for prefix in [
        TOOL_RESULTS_SUBDIR,
        LEGACY_TOOL_RESULTS_SUBDIR,
        &format!("./{TOOL_RESULTS_SUBDIR}"),
        &format!("./{LEGACY_TOOL_RESULTS_SUBDIR}"),
    ] {
        if norm.starts_with(prefix) {
            return true;
        }
    }
    false
}
