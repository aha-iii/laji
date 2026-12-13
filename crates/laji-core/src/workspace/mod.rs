//! Workspace 沙箱：所有 builtin 文件/Shell 操作的路径边界。

mod paths;

pub use paths::{
    ensure_workspace_laji, path_escapes_workspace, relative_to_workspace, resolve_in_workspace,
    resolve_read_path, validate_workspace_root, workspace_key, LAJI_DIR,
    SOURCE_SEARCH_EXCLUDED_GLOBS,
};
