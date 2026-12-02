//! Confirm-before-edit v2：写类工具前校验 Page/Cite 覆盖。

use std::path::Path;

use laji_core::{resolve_in_workspace, ToolKind};
use serde_json::Value;

use crate::session_tool_cache::SessionToolCache;

const WRITE_TOOLS: &[&str] = &[
    "builtin:apply_patch",
    "builtin:write_file",
    "builtin:edit_files",
    "builtin:delete_file",
    "builtin:rename_file",
    "builtin:edit_notebook",
    "builtin:fix_lints",
];

pub fn check_write_allowed(
    workspace: &Path,
    cache: &SessionToolCache,
    workspace_key: &str,
    session_root: &str,
    tool_name: &str,
    kind: ToolKind,
    arguments_json: &str,
) -> Result<(), String> {
    if kind != ToolKind::Write && !WRITE_TOOLS.contains(&tool_name) {
        return Ok(());
    }
    let paths = write_target_paths(tool_name, arguments_json);
    if paths.is_empty() {
        return Ok(());
    }
    for path in paths {
        if cache.path_has_coverage(workspace_key, session_root, &path) {
            continue;
        }
        if missing_or_new_file(workspace, &path) {
            continue;
        }
        return Err(format!(
            "edit blocked (confirm-before-edit): `{path}` has no Page/Cite coverage in this session. \
             Use `builtin:read_file` or attach `@` / editor selection before editing."
        ));
    }
    Ok(())
}

pub fn write_target_paths(tool_name: &str, arguments_json: &str) -> Vec<String> {
    let Ok(v) = serde_json::from_str::<Value>(arguments_json) else {
        return Vec::new();
    };
    match tool_name {
        "builtin:apply_patch" | "builtin:write_file" | "builtin:delete_file" => {
            str_field(&v, "path").into_iter().collect()
        }
        "builtin:rename_file" => str_field(&v, "path")
            .into_iter()
            .chain(str_field(&v, "new_path"))
            .collect(),
        "builtin:edit_files" => v
            .get("files")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|f| str_field(f, "path")).collect())
            .unwrap_or_default(),
        "builtin:edit_notebook" => str_field(&v, "path").into_iter().collect(),
        _ => Vec::new(),
    }
}

fn missing_or_new_file(workspace: &Path, rel: &str) -> bool {
    match resolve_in_workspace(workspace, rel) {
        Ok(p) => !p.exists(),
        Err(_) => true,
    }
}

fn str_field(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apply_patch_path() {
        let paths = write_target_paths("builtin:apply_patch", r#"{"path":"src/a.rs","hunks":[]}"#);
        assert_eq!(paths, vec!["src/a.rs"]);
    }
}
