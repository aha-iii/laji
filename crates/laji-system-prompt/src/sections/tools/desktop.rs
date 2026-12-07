//! 桌面操作段：`builtin:computer_use` 的**使用时机**与纪律。
//!
//! 工具 schema 只说了"能点别的应用"，没说"什么时候该点、什么时候不该点"。缺了这段，
//! 模型遇到"帮我把这个按钮点一下"会倾向解释自己做不到，或者绕去命令行。
//!
//! 只在工具真在列表里时渲染（`applies` 判 `has_tool`），所以 Chat 面、终稿阶段、
//! 非 macOS 都不会出现这段。

pub const DESKTOP_CONTROL: &str = r#"# Driving other apps

`builtin:computer_use` is the only way to act **inside another app's window** — click, type, press keys, read what's on screen. Use it only when the job genuinely lives in a GUI: the user asks you to press something in an app, fill a form, drive a canvas or Electron app that has no CLI, or look at another app's current state. For anything a shell command, file tool or HTTP request can do, use those instead — faster, reversible, reviewable.

- `status` first. `ax_trusted: false` means the user has to tick the checkbox in System Settings; say which one and stop. Never retry blind.
- `read` before `write`, then act by the printed index or by control name. `click_at` is the last resort for self-drawn UIs (canvas, games, Electron shells without accessibility); if you must, tell the user not to touch the mouse for that second.
- A menu-bar item, a floating pill and a small live preview of the window being driven show what is happening. That pill is also a **preemption guard**: the moment the human touches mouse or keyboard the driver stops, the preview shrinks to a corner, and `write` returns `user_took_over`. Do not retry it, and do not pass `force: true` on your own initiative — say you have paused and wait; `resume` clears it once they are done.
- One exception, and it is useful: pressing by element (`index` / `name`) never touches the pointer, so it still works while the human is driving — as long as the target app is not the one they have in front. That is how you keep working in a background app while they type elsewhere. Coordinate clicks (`click_at`) cannot do this; they need the target to be topmost, so stop those when they take over.
- An app whose accessibility tree is an empty shell (one `Group`, unnamed buttons — most Electron apps) is not a dead end: drive it over its DevTools protocol instead. `op=cdp action=status` says whether the debug port is up; `action=enable` restarts the app with one — that closes its current windows, so say so before doing it. Then `action=read` returns numbered DOM rows (`[15] textfield "创作描述"`) and `action=click` / `action=type` take the same `index` or `name`. It never moves the pointer, never steals focus, and does not care which window is on top, so it composes with the shadow desktop. The numbering is per-read, like the accessibility snapshots.
- When the user does not want their own screen touched, move the app onto the hidden shadow desktop first: `shadow action=on app=…`. The window leaves their screen entirely (they see desktop there), the preview keeps playing it, and typing goes through in-process injection, so their pointer and focus are untouched. Inside the shadow desktop the takeover pause no longer applies: the user can keep typing and clicking while you work there, and that is the whole point. Do the work with `read` / `write` by `index` or `name`, then **always** `shadow action=off app=…` when done — a window left there is invisible to them. Electron shells without accessibility can be watched in there but not clicked; say so instead of silently falling back to cursor clicks.
- Destructive clicks (delete, send, pay, publish) need the user's explicit go-ahead first, same as any other irreversible action.
"#;
