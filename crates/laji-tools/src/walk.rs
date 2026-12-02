//! 尊重 `.gitignore` / `.ignore` 的 workspace 遍历，供 list_dir / glob / grep 回退共用。

use std::path::Path;

use ignore::WalkBuilder;

/// 默认永远跳过的目录：即使未被 .gitignore 覆盖也不该进入模型上下文。
/// `.laji/` 是 Agent 专用目录（`core::memory::MEMORY_DIR`），由上下文引擎单独注入；`.nerve/` 为旧版目录仍跳过。
const ALWAYS_SKIP: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    laji_core::memory::MEMORY_DIR,
    laji_core::workspace_agent::LEGACY_DIR,
];

/// 构造遍历器：hidden 文件保留（`.cursor/` 等有意义），但跳过 [`ALWAYS_SKIP`]。
pub fn walker(root: &Path, max_depth: Option<usize>) -> ignore::Walk {
    let mut b = WalkBuilder::new(root);
    b.hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .follow_links(false)
        .max_depth(max_depth)
        .filter_entry(|e| {
            e.file_name()
                .to_str()
                .map(|n| !ALWAYS_SKIP.contains(&n))
                .unwrap_or(true)
        });
    b.build()
}

/// 相对 workspace 的路径（统一 `/` 分隔，供模型阅读）。
pub fn relative(root: &Path, path: &Path) -> String {
    laji_core::workspace::relative_to_workspace(root, path)
}

/// 前 `probe` 字节含 NUL 视为二进制；避免把二进制喂给模型。
pub fn looks_binary(bytes: &[u8]) -> bool {
    let probe = bytes.len().min(8 * 1024);
    bytes[..probe].contains(&0)
}
