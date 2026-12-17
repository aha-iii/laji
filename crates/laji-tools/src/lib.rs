//! # laji-tools
//!
//! Builtin [`Tool`](laji_core::Tool) 实现与 [`ToolRegistry`] 路由。
//!
//! ## 工具清单
//!
//! | 名称 | 类别 | 说明 |
//! |------|------|------|
//! | `builtin:read_file` | ReadOnly | 带行号读取；Vision Run 下读图登记 `ToolMediaOutcome` |
//! | `builtin:list_dir` | ReadOnly | 目录列表（尊重 .gitignore） |
//! | `builtin:glob` | ReadOnly | 按 glob 找文件 |
//! | `builtin:grep` | ReadOnly | ripgrep 优先，缺失时内置 regex 回退（**唯一的内容检索入口**） |
//! | `builtin:lsp_symbol` | ReadOnly | IDE LSP definition/references；需 IDE 桥（无索引回退） |
//! | `builtin:apply_patch` | Write | 单文件 search/replace hunks（模糊回退），全部命中才写盘 |
//! | `builtin:write_file` | Write | 新建 / 覆盖整文件 |
//! | `builtin:edit_files` | Write | 多文件 PatchSet 事务（replace / create / delete / rename） |
//! | `builtin:delete_file` | Write | 删除单文件 |
//! | `builtin:rename_file` | Write | 移动 / 重命名单文件 |
//! | `builtin:run_terminal` | Execute | Unix `sh -lc`；Windows `powershell -Command` / `cmd /C`（`[tools.shell].windows`），超时强杀 |
//! | `builtin:update_todos` | ReadOnly | 任务清单整份替换；无文件副作用，经 `RunContext::publish` 交给 Loop 发事件 |
//! | `builtin:remember` | Write | 追加一条项目记忆到 `.laji/memory.md`（不经 checkpoint） |
//! | `builtin:subagent` | ReadOnly | 委派子 agent（`mode=sync|async`；默认 sync） |
//! | `builtin:async_subagent` / `spawn_subagent` | ReadOnly | 兼容别名 |
//! | `builtin:wait_subagent` / `list_subagents` / `cancel_subagent` / `suspend_subagent` / `resume_subagent` / `send_subagent` | ReadOnly | 子 agent 控制 |
//! | `builtin:web_search` | ReadOnly | 网页搜索（Brave 或 DuckDuckGo）；Chat/Code 通用 tier |
//! | `builtin:web_fetch` | ReadOnly | 抓取公开 HTTP(S) URL；Chat/Code 通用 tier |
//! | `builtin:read_lints` | ReadOnly | IDE Problems 诊断（IDE 桥 `/diagnostics`） |
//! | `builtin:fix_lints` | Write | IDE QuickFix 自动修 lint |
//! | `builtin:browser_*` | ReadOnly | IDE 浏览器 navigate/snapshot/click/type |
//! | `builtin:app_probe` | ReadOnly | 桌面渲染层探针：DOM 变更/热点、长任务、IPC 调用数（宿主桥 `/debug/probe`） |
//! | `builtin:app_eval` | Execute | 在桌面渲染进程求值 JS（宿主桥 `/debug/eval`，需审批） |
//! | `builtin:app_input` | Execute | 合成真实键鼠输入以复现用户操作（宿主桥 `/debug/input`，需审批） |
//! | `builtin:computer_use` | Execute | 操作**别的应用**：macOS AX / Windows UI Automation 读控件、点击、打字、截图（需审批） |
//! | `builtin:generate_image` | Write | OpenAI 生图写入 workspace |
//! | `builtin:generate_video` | Write | OpenRouter 异步视频 job（提交→轮询→落盘）写入 workspace |
//! | `builtin:extract_archive` | ReadOnly | zip/tar/tgz 解压到 `.laji/extract/` |
//! | `builtin:edit_notebook` | Write | Jupyter `.ipynb` 单元格编辑（Code 面） |
//!
//! MCP 工具（P2）使用 `mcp:<connector>:<name>`，由 Hub 注册进同一 Registry。
//!
//! ## 边界
//!
//! - 策略判断不在工具内；Loop 调用 `PolicyEngine` 后才 `invoke`。
//! - Side(MCP/shell/web/subagent) 超大输出一律由 runtime spill（落盘 + 短引用）；
//!   未超 spill 阈值但超 inline 上限时按预算保头尾截断（[`truncate_output_with`]，per-tool 可覆盖）。
//! - 所有写类工具都经 `laji-edit` 的 PatchSet 落盘（[`edit_common`]）：原子写、失败回滚、
//!   当前 Run 的 checkpoint 快照；`Tool::preview` 用同一份 plan 生成 unified diff（[`diff`] 由 edit crate 提供）。

mod apply_patch;
mod ask_questions;
mod assemble;
mod delete_file;
pub use laji_edit::diff;
mod edit_common;
mod edit_files;
mod glob;
mod grep;
mod limits;
mod list_dir;
mod lsp_symbol;
mod manifest;
mod providers;
mod read_file;
mod read_tool_artifact;
mod registry;
mod remember;

pub use remember::{CorrectMemoryTool, ForgetMemoryTool, RememberTool};
mod app_eval;
mod app_input;
mod app_probe;
#[cfg(any(windows, target_os = "macos"))]
pub mod computer_use;
mod async_subagent;
mod browser;
mod edit_notebook;
mod extract_archive;
mod fix_lints;
mod generate_image;
mod generate_video;
mod host_bridge;
mod ide_bridge;
mod read_lints;
mod rename_file;
mod run_terminal;
pub mod sandbox;
mod sandbox_port;
mod shell_guard;
mod stream_output;
mod subagent;
mod subagent_common;
mod subagent_control;
mod tool_media;
mod tool_progress;
mod update_todos;
mod walk;
mod web_fetch;
mod web_search;
mod web_util;
mod write_file;

pub use assemble::assemble_tool_registry;
pub use laji_core::resolve_in_workspace;
pub use lsp_symbol::LspSymbolTool;
pub use manifest::missing_core_tools;
pub use providers::{BuiltinToolProvider, PluginToolProvider};
pub use registry::{
    builtin_tool_arcs, err_output, ok_output, truncate_output, truncate_output_with, ToolRegistry,
    APP_EVAL_TOOL, APP_INPUT_TOOL, APP_PROBE_TOOL, APP_RUNTIME_TOOLS, ASK_QUESTIONS_TOOL,
    ASYNC_SUBAGENT_TOOL, BROWSER_CLICK_TOOL, BROWSER_NAVIGATE_TOOL, BROWSER_SNAPSHOT_TOOL,
    BROWSER_TYPE_TOOL, CANCEL_SUBAGENT_TOOL, CORRECT_MEMORY_TOOL, EDIT_NOTEBOOK_TOOL,
    FIX_LINTS_TOOL, FORGET_MEMORY_TOOL, GENERATE_IMAGE_TOOL, GENERATE_VIDEO_TOOL,
    LIST_SUBAGENTS_TOOL, MAX_TOOL_OUTPUT,
    READ_LINTS_TOOL, REMEMBER_TOOL, RESUME_SUBAGENT_TOOL, SEND_SUBAGENT_TOOL, SPAWN_SUBAGENT_TOOL,
    SUBAGENT_TOOL, SUSPEND_SUBAGENT_TOOL, UNIVERSAL_BUILTIN_TOOLS,
    UPDATE_TODOS_TOOL, WAIT_SUBAGENT_TOOL, WEB_FETCH_TOOL, WEB_SEARCH_TOOL,
};
pub use sandbox::{SandboxAdapter, SandboxRegistry};
pub use sandbox_port::{default_sandbox_port, DefaultSandboxPort};
pub use shell_guard::{evaluate as evaluate_shell_guard, ShellGuardVerdict};
pub use update_todos::render_summary as render_todo_summary;

/// 工具参数解析失败统一走 `AgentError::Tool`；Loop 会把它回灌给模型。
pub(crate) fn parse_args<T: serde::de::DeserializeOwned>(json: &str) -> laji_core::AgentResult<T> {
    serde_json::from_str(json)
        .map_err(|e| laji_core::AgentError::Tool(format!("invalid arguments: {e}")))
}
