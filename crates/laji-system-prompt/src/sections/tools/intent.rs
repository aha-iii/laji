//! Step titles for the run timeline.
//!
//! Every `builtin:` tool carries an `intent` parameter (injected by
//! `laji_tools::ToolRegistry::definitions`); the UI renders it as the whole title of the fold row
//! that hides that stretch of work — `定位渲染循环`. A call that skips `intent` leaves its fold
//! row stuck on the generic placeholder head (「继续处理任务」/「Working…」) for the whole batch,
//! which reads as noise, so the warning below matches that reality.
//!
//! This section lives on `ToolsMethod` and applies whenever code tools exist, **not** under
//! `builtin:tool_inventory`: that contributor only renders in `ContextInjectionMode::Full`, and
//! the default mode is `Lazy`, so a rule parked there would never reach the model.

pub const TOOL_INTENT: &str = r#"# Step titles (`intent`)
- Every `builtin:` tool call carries an `intent` field: the one-line title the run timeline shows for this stretch of work.
- Write it in the language the user writes in, 20 characters or fewer, no trailing punctuation — `定位渲染循环`, `换统一图标`, `跑 desktop 回归`.
- Describe the work, not the call: `定位渲染循环` not `grep 渲染循环`, `补 3 条测试` not `apply_patch`.
- This is the headline the reader sees instead of a step count. A call without `intent` leaves its batch's fold row stuck on the meaningless placeholder 「继续处理任务」 until the batch ends, so fill it on every call — even when the path already says what the file is.
"#;
