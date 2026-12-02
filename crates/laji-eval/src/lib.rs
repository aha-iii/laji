//! # laji-eval
//!
//! 评测 harness：把 fixture 任务交给进程内组装的 `RunExecutor`（与 daemon 相同的 Loop、工具、
//! 策略与上下文引擎），度量成功率、token 与耗时，并支持回放式模型做零成本回归。
//!
//! | 模块 | 职责 |
//! |------|------|
//! | [`task`] | `task.toml` / `check.toml` 解析与 fixture 加载 |
//! | [`replay`] | `ReplayModelClient`（按序回放）、`RecordingModelClient`（录制）、请求指纹 |
//! | [`runner`] | 隔离目录、`RunExecutor` 组装、事件汇总、超时取消、并发 |
//! | [`checks`] | `check.toml` 断言执行 |
//! | [`report`] | 聚合、JSON / Markdown / 终端表格、baseline 回归比较 |
//!
//! ## 依赖方向
//!
//! 本 crate 依赖 runtime / tools / store / context / index / model / policy / core；
//! **不得**被任何非 eval crate 依赖（`scripts/check-crate-deps.sh` 校验）。

pub mod checks;
pub mod error;
pub mod replay;
pub mod report;
pub mod runner;
pub mod task;

pub use checks::{CheckResult, RunObservation};
pub use error::{EvalError, EvalResult};
pub use replay::{
    digest_messages, fingerprint_of, load_replay, save_replay, MeteredModelClient, RecordedChunk,
    RecordingModelClient, ReplayModelClient, ReplayRecord,
};
pub use report::{Comparison, Distribution, Report, DEFAULT_TOKEN_REGRESSION_PERCENT};
pub use runner::{
    cleanup_stale, run_all, run_task, sanitize_slug, ModelSource, RunOptions, RunResult, ToolStat,
    TMP_PREFIX,
};
pub use task::{
    load_fixtures, Category, CheckSpec, ExpectStatus, Fixture, TaskApprovalMode, TaskSpec,
};

/// Rust fixture 的 `cargo test` 共享的 target 目录名（在 `tmp_root` 下）。
pub const CARGO_TARGET_DIR_NAME: &str = "nerve-eval-cargo-target";

/// 为子进程（`run_terminal` 与 `command` 断言）准备进程级环境：
/// - `CARGO_TARGET_DIR` 未设置时指向 `<tmp_root>/nerve-eval-cargo-target`，多个 Rust fixture 共用编译产物；
/// - `CARGO_INCREMENTAL=0`，减少磁盘占用。
///
/// 只在进程启动、尚未 spawn 任何线程 / 任务前调用（`set_var` 的线程安全约束）。
pub fn prepare_process_env(tmp_root: &std::path::Path) {
    if std::env::var_os("CARGO_TARGET_DIR").is_none() {
        std::env::set_var("CARGO_TARGET_DIR", tmp_root.join(CARGO_TARGET_DIR_NAME));
    }
    std::env::set_var("CARGO_INCREMENTAL", "0");
}
