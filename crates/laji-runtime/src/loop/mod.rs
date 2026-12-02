//! Agent Loop **Runtime Core**：LLM 流式轮次 → 策略 → 审批 → Tool 执行 → 回灌。
//!
//! ## 分层
//!
//! - **本模块**：Turn 编排与工具批次（内核，插件不可替换）。
//! - [`crate::control`]：Cancel / Approve 命令入口。
//! - [`crate::hooks`]：`run_start` / `pre_tool_use` / `post_tool_use` 挂点。
//! - [`crate::events`]：RunEvent 写出与只读订阅。
//!
//! ## 子模块
//!
//! | 文件 | 职责 |
//! |------|------|
//! | [`engine`] | `execute_run` / Turn 主循环 |
//! | [`deps`] | `RunRequest` / `RunDeps` |
//! | [`model`] | 模型调用、用量、回退链 |
//! | [`context`] | 上下文 breakdown、L4 压缩 |
//! | [`tool_exec`] | tool call 分类与并发/串行执行 |
//! | [`approval_flow`] | 审批等待与取消收尾 |
//! | [`plan_flow`] | Plan 模式外部 planner |
//! | [`repeat_guard`] | 同一 (工具名, 参数) 反复出现时熔断 |
//! | [`side_events`] | 工具旁路事件 → RunEvent |
//!
//! 状态与事件顺序不变量见 `docs/ARCHITECTURE.md §4.1`；三分法见 `docs/RUN-RUNTIME-LAYERS.md`。

mod approval_flow;
mod context;
mod deps;
mod engine;
mod model;
mod plan_flow;
mod repeat_guard;
mod side_events;
mod tool_exec;

pub use deps::{RunDeps, RunRequest};
pub use engine::execute_run;

pub(crate) use engine::execute_run_impl;
