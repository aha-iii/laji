//! Repository search guidance — injected under `# Workspace context` / `## Capabilities`,
//! not standalone.
//!
//! 代码索引已下线（见 `docs/代码检索去索引化-设计与迁移.md`）：检索入口只剩
//! `builtin:grep`（ripgrep 子进程）。这段文字是模型在 Code 面**唯一**的检索行为指引，
//! 因此必须明说「没有预注入的仓库地图/片段」以及「查定义要自己写正则」。

pub const WORKSPACE_CAPABILITIES: &str = r#"- `builtin:grep`: the only repository search entry (ripgrep semantics, respects .gitignore). Use it for exact strings, error messages, every call site of an identifier, and definitions — write the pattern yourself, e.g. `(fn|struct|enum|trait|impl|class|def|function|type|const|interface)\s+Name\b`.
- `builtin:glob` / `builtin:list_dir`: find files by name and browse directory structure.
- There is **no** code index and **no** pre-fetched repository map in this session: nothing about the codebase is pre-injected. Everything you cite must come from a tool result in this run, and must be confirmed with `builtin:read_file` before you edit.
"#;
