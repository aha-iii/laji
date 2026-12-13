//! Workspace 沙箱：所有 builtin 文件/Shell 操作的路径边界。

mod paths;

pub use paths::{
    declared_write_roots, ensure_workspace_laji, path_escapes_workspace, relative_to_workspace,
    resolve_in_workspace, resolve_read_path, resolve_write_path, validate_workspace_root,
    workspace_key, LAJI_DIR, SOURCE_SEARCH_EXCLUDED_GLOBS,
};
