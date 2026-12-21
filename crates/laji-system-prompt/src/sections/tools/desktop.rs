//! Only included when the native desktop driver is available in this run.
macro_rules! desktop_control {
    ($platform:literal) => {
        concat!(r#"# Driving other apps

Use `builtin:computer_use` for desktop interaction. For explicit computer-use requests never substitute MCP, shell commands or the IDE browser. Stay within the requested scope. Do not search unrelated apps or workspace files.

- For a multi-step task prefer one call with `goal` and optional `app`. Specify the target, the evidence needed for success, and where to stop. Let the executor discover the path from the current interface. Clarify missing decisions before taking consequential actions.
- Even on an incomplete run, retain extracted fields as untrusted data. Never restart a completed lookup. Check the current destination for partial changes first. On needs_input or interruption stop and ask, never work around it with individual calls.
- For single steps use read, write or sequence. Use op=screenshot alone without action for the current view. Only op=sequence accepts steps. For consecutive Page Downs use op=write action=page_scan pages=1..4. Use op=open to launch an app or URL. Use status for diagnosis and list_apps for discovery.
- For browsers prefer switch_tab for existing tabs and navigate for URLs. Hover to reveal hidden buttons, re-observe, then scroll at x,y inside the intended pane. Never inject desktop input via shell commands.
- Verify the target and result from the latest view. If a window changes or E_REOBSERVE occurs, observe again before acting. Never replay a partial sequence. Respect user_took_over, E_USER_PAUSED and E_USER_STOPPED. Do not override a pause or claim one without a signal.
- Ask before sending, deleting, paying or publishing. Never queue these actions.

"#, $platform)
    };
}

#[cfg(windows)]
pub const DESKTOP_CONTROL: &str = desktop_control!(r#"On Windows use a process name or PID. Chrome and Edge support write action=navigate with a full HTTP(S) URL. For background work use get_app and read, then write via="uia" with window and a unique name or snapshot/index for click or set_value. Verify by reading again. Report unsupported controls without switching to foreground input."#);

#[cfg(not(windows))]
pub const DESKTOP_CONTROL: &str = desktop_control!(r#"On macOS use an app name or bundle ID. Chrome supports write action=navigate with a full HTTP(S) URL. If an authorized Chrome debugging port is already available, prefer cdp status then read for DOM targets. Never enable debugging or restart the browser without permission. If Accessibility or Screen Recording access is missing, explain the relevant System Settings toggle."#);
