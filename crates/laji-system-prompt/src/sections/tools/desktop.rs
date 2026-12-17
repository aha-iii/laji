//! Only included when the native desktop driver is available in this run.
#[cfg(windows)]
pub const DESKTOP_CONTROL: &str = r#"# Driving other apps

On Windows default to `builtin:computer_use` for desktop tasks. It drives UI Automation and Win32 directly. Never substitute MCP, shell commands, or the IDE browser when blocked. Report the blocker.
- **Default fast path (`op="run"`, default)**: For multi-step desktop or browser workflows (opening a website, navigating Gmail, filling forms, scrolling/reading pages), prefer ONE call `{"goal":"...","app":"chrome"}`. It runs an isolated low-latency streaming vision loop that focuses the target app, captures downscaled change frames automatically, batches consecutive actions line-by-line, and stops to ask the user before irreversible actions (sending, deleting, paying, publishing).
- For single deterministic steps, target an open app by process name or PID (`read` / `write` / `sequence`). For Chrome or Edge, `{"op":"write","app":"chrome","action":"navigate","text":"https://example.org/"}` automatically activates the window and verifies the URL before Enter.
- For the current page use screenshot. For consecutive Page Downs use {"op":"write","app":"chrome","action":"page_scan","pages":3}. Never use page_scan as op.
- Stay within the requested apps. For a contact lookup in WeCom use app="wxwork" and a single goal. Do not search workspace files for personal contacts unless requested. If message content is missing, clarify it before composing or sending.
- For background work, use get_app and read, then write via="uia" with window and a unique name or snapshot/index for click or set_value. Verify by reading again. Report unsupported controls without switching to foreground input.
- Ask before sending, deleting, paying or publishing. Never queue those actions. Stop on user_took_over, E_USER_PAUSED or E_USER_STOPPED and wait for the user. Never replay a partial sequence.
"#;

#[cfg(not(windows))]
pub const DESKTOP_CONTROL: &str = r#"# Driving other apps

When the user explicitly requests computer-use, computer_use, computer use, or 系统自带的电脑操作, use `builtin:computer_use` for desktop interaction, including Chrome and Gmail in the user's existing browser. This takes priority over general shell and browser preferences. Never substitute MCP, IDE browser tools, shell commands, open, or osascript for an explicit desktop request. If blocked, report the exact missing capability and wait.

- **Default fast path (`op="run"`)**: For multi-step desktop or browser workflows (opening a website, navigating Gmail, filling forms, scrolling/reading pages), prefer ONE call `{"op":"run","app":"Google Chrome","goal":"..."}`. It executes inside an isolated low-latency streaming vision loop that focuses the target app, captures downscaled JPEG frames automatically, batches consecutive actions line-by-line, and stops to ask the user before irreversible actions (sending, deleting, paying, publishing). Do NOT manually loop `write:key` + `screenshot` one step at a time in the main conversation when `op="run"` can handle it.
- For single deterministic steps or reading accessibility text directly, use `read` / `write` / `sequence` / `cdp`. Never pass `action` with `op="status"`, `op="read"`, `op="screenshot"`, or `op="resume"`.
- In Google Chrome, `{"op":"write","app":"Google Chrome","action":"navigate","text":"https://example.org/"}` automatically focuses Chrome, types the URL, presses Return, and returns a compact read.
- **Launching apps**: Always use `{"op":"open","app":"<App Name>"}` (or `op="run"` which auto-launches apps) to open macOS apps like Chrome, T3 Code (Beta), Finder, etc. Do NOT use `run_terminal` with `open -a` or `osascript`, because the terminal sandbox blocks LaunchServices (`-54`).
- Use `status` once only if diagnosing permissions; `list_apps` only for discovery. If AX or Screen Recording access is missing, explain the System Settings toggle.
- Respect `user_took_over`, `E_USER_PAUSED`, and `E_USER_STOPPED`. Never override them with `force` or `resume`. Ask before irreversible actions such as sending, deleting, paying, or publishing.
"#;
