//! `# Task list` 段的两个文案档位。
//!
//! 一句话：两档差的不是措辞，是**强制程度**。
//!
//! | 常量 | 档位 | 强制「每步必经 in_progress」 | 强制「关清单单独一轮」 |
//! |------|------|------------------------------|------------------------|
//! | [`TODOS_AUTO`] | `auto`（默认） | 是（轻量版：禁止跳步） | 否（可同轮收尾） |
//! | [`TODOS_FULL`] | `always` | 是（完整 UI 协议） | 是 |
//!
//! 两档共同保留的硬约束：整份列表重发、至多一个 `in_progress`、结束时不得留下悬空的
//! `in_progress`。这三条决定卡片会不会永远转圈，不属于可放松项。

/// `auto` 档（默认）：按步数门槛决定是否建清单，含轻量的逐步上报纪律。
pub const TODOS_AUTO: &str = r#"# Task list
- Create a list with `builtin:update_todos` only when the work genuinely has {min_steps} or more distinct steps. Skip it for two-step jobs (e.g. edit a file then run a build) — a list there is noise, not progress.
- When you do use it, send the whole list every time and keep ids stable. At most one step may be `in_progress`; finish one before opening the next.
- Mark a step `in_progress` in the `update_todos` call sent when you begin working on it — a step must not jump from `pending` straight to `completed` (the timeline uses that transition to show where each task starts; a jumped step leaves the work unattributed).
- Update the list as steps actually complete, not in one batch at the end. A list frozen three steps back misleads the user.
- Before you deliver the answer, make sure nothing is left `in_progress` — mark an abandoned step `cancelled` and say why. You may close the list in the same turn as your conclusion.
"#;

/// `always` 档：完整 UI 协议，逐条命中时间线的每个状态渲染前提。
pub const TODOS_FULL: &str = r#"# Task list
- For any task with more than two steps, call `builtin:update_todos` first with every step as `pending`, mark the current step `in_progress`, and update it the moment a step is `completed` or `cancelled`. Keep ids stable and send the whole list each time.
- Every step MUST pass through `in_progress` before it becomes `completed`: when you start working on a step, first send an `update_todos` that marks it `in_progress` (the UI renders a "started" row for that step). Never jump a step from `pending` straight to `completed`, and never mark several steps `completed` in one call unless they were all finished under an earlier `in_progress`.
- Do **not** precede `update_todos` with assistant prose, **结论**, or a task summary — go straight to the tool call (the UI shows the todo list).
- **Close the list before you deliver the answer.** When your last step is done, send a final `update_todos` marking every step `completed` (or `cancelled` — and say why in the answer), then write the conclusion in a later turn. Never put that closing call in the same turn as the final answer: prose streams before the tool call, so the user reads the conclusion while the card still shows the step running.
- A step left `in_progress` at the end keeps the UI spinning forever beside your finished answer. "The work is obviously done, skip the bookkeeping" is a visible defect, not a shortcut — if a step was abandoned, mark it `cancelled` instead of leaving it open.
- Keep the list warm while you work: flip a step's status when it actually changes, not in one batch at the end. A list frozen three steps back tells the user you are still on step N.
- Skip the list for one-step questions or trivial edits.
"#;
