//! Windows UI Automation driver packaged in the same crate as the tool.
//! The bootstrap is fixed. Only the embedded source is compiled, once per
//! session. Model-supplied data goes exclusively to the JSON reader.
use super::*;

#[cfg(windows)]
pub(super) fn locate() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("SystemRoot")?);
    let host = root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    (host.is_absolute() && host.is_file()).then_some(host)
}

#[cfg(windows)]
pub(super) fn configure(command: &mut Command) {
    command.creation_flags(0x08000000).args([
        "-NoLogo", "-NoProfile", "-NonInteractive", "-MTA", "-Command",
        include_str!("../../computer_use/windows-host.ps1"),
    ]);
}

#[cfg(windows)]
pub(super) fn source() -> String {
    use base64::Engine;
    let mut line = base64::engine::general_purpose::STANDARD
        .encode(concat!(
            include_str!("../../computer_use/windows.cs"),
            "\n",
            include_str!("../../computer_use/windows-glow.cs")
        ));
    line.push('\n');
    line
}

pub(super) fn request_budget(op: &str, cold: bool, fallback: u64) -> u64 {
    let cap = match op {
        "status" | "finish" | "list_apps" | "get_app" => 3,
        "frame" | "screenshot" | "read" | "watch" => 6,
        "write" => 10,
        _ => fallback,
    };
    fallback.min(if cold { cap.max(12) } else { cap })
}

pub(super) fn wait_for_pointer(status: &Value) -> Result<bool, String> {
    if status["stopped"] == true {
        return Err("E_USER_STOPPED".into());
    }
    match (status["suspended"].as_bool(), status["temporary"].as_bool()) {
        (Some(false), _) => Ok(false),
        (Some(true), Some(true)) => Ok(true),
        _ => Err("E_USER_PAUSED 已暂停或用户已接管，已取消剩余动作。请等待用户继续，不要重试。".into()),
    }
}

pub(super) fn definition() -> ToolDefinition {
    ToolDefinition {
        name: crate::registry::COMPUTER_USE_TOOL.into(),
        kind: ToolKind::Execute,
        description: "Default Windows desktop tool. Pass `goal` (and optional `app`, e.g. \"chrome\" or \"msedge\") to run the fast streaming vision executor in ONE call—it automatically focuses the app, captures downscaled change frames, batches actions line-by-line, and stops to ask the user before irreversible actions (sending, deleting, paying, publishing). Set `op` to read/write/sequence/screenshot/watch/status only for a single explicit low-level step. On user_took_over, E_USER_PAUSED or E_USER_STOPPED wait for the user.".into(),
        parameters_schema: json!({
            "type":"object",
            "properties":{
                "goal":{"type":"string","description":"Primary parameter (when op is omitted or \"run\"): clear multi-step desktop/browser objective to complete."},
                "app":{"type":"string","description":"Process name (chrome, msedge, notepad) or PID. Optional for run; required for low-level window operations."},
                "op":{"type":"string","enum":["run","open","status","list_apps","get_app","read","write","sequence","screenshot","watch"],"description":"Defaults to \"run\" (recommended fast streaming executor). Use \"open\" to launch any installed app or URL."},
                "max_steps":{"type":"integer","minimum":1,"maximum":200,"description":"run only: upper bound on visual planning rounds (defaults to session settings, max 200)."},
                "window":{"type":"integer","description":"Stable window handle from get_app. Required when ambiguous."},
                "action":{"type":"string","enum":["focus","click","click_at","doubleclick","rightclick","hover","scroll","set_value","type","key","navigate","switch_tab","page_scan"]},
                "via":{"type":"string","enum":["uia","cursor"],"description":"Use uia with write click/set_value on a named or indexed control to act without activating its window or moving the mouse. No coordinate fallback. Use cursor for foreground input."},
                "index":{"type":"integer","description":"Control number from read. Include snapshot."},
                "snapshot":{"type":"string"},
                "name":{"type":"string","description":"Exact unique control label for click or set_value."},
                "text":{"type":"string","description":"Plain text or full HTTP(S) URL for navigate."},
                "key":{"type":"string","description":"Navigation key, enter, escape, backspace or ctrl+l/f/a/c/v/s."},
                "x":{"type":"number","description":"Screen x for click_at/doubleclick/rightclick."},
                "y":{"type":"number","description":"Screen y for click_at/doubleclick/rightclick."},
                "dy":{"type":"integer","description":"Vertical scroll delta (negative scrolls down)."},
                "pages":{"type":"integer","minimum":1,"maximum":4,"description":"Use op=write action=page_scan pages=1..4 for one ordered image."},
                "observe":{"type":"boolean","description":"Read back controls after writing."},
                "max_chars":{"type":"integer"},
                "condition":{"type":"string","description":"Short visual condition to check with watch."},
                "steps":{"type":"array","minItems":1,"maxItems":8,"items":{
                    "type":"object","required":["action"],"additionalProperties":false,
                    "properties":{
                        "action":{"type":"string","enum":["key","type","click","wait_for"]},
                        "key":{"type":"string","description":"Navigation keys or ctrl+f only."},
                        "text":{"type":"string"},"name":{"type":"string"}
                    }
                }}
            }
        }),
    }
}

// Check the complete queue before any input can reach a window. Nested
// requests cannot override the target, run ID, or screenshot destination.
pub(super) fn validate(args: &Args) -> Result<(), &'static str> {
    if args.via.as_deref() == Some("uia")
        && (args.op != "write" || !matches!(args.action.as_deref(), Some("click" | "set_value")))
    {
        return Err("后台 UI Automation 仅支持 write click 或 set_value。");
    }
    match args.op.as_str() {
        "run" | "open" | "status" | "list_apps" => return Ok(()),
        "get_app" | "read" | "write" | "sequence" | "screenshot" | "watch" => {}
        _ => return Err("Windows 不支持该操作。翻页请用 op=write action=page_scan pages=1..4，查看当前画面用 op=screenshot。"),
    }
    if args.app.as_deref().unwrap_or("").trim().is_empty() {
        return Err("请指定 app（进程名或 PID）。");
    }
    if args.op != "sequence" {
        return Ok(());
    }
    let steps = args.steps.as_deref().unwrap_or_default();
    if !(1..=8).contains(&steps.len()) {
        return Err("sequence 需要 1–8 个步骤。");
    }
    for step in steps {
        let valid = match step["action"].as_str() {
            Some("key") => matches!(step["key"].as_str(), Some(
                "tab" | "escape" | "up" | "down" | "left" | "right" | "home" |
                "end" | "pageup" | "pagedown" | "ctrl+f"
            )),
            Some("type") => step["text"].as_str().is_some_and(|s|
                (1..=512).contains(&s.len()) && !s.chars().any(char::is_control)),
            Some("click" | "wait_for") => step["name"].as_str().is_some_and(|s|
                (1..=256).contains(&s.trim().len())),
            _ => false,
        };
        if !valid || step.as_object().map(|obj| obj.len()) != Some(2) {
            return Err("队列包含不支持的动作或参数，未执行。");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_temporary_pointer_motion_can_wait() {
        assert_eq!(wait_for_pointer(&json!({"suspended":true,"temporary":true})), Ok(true));
        assert_eq!(wait_for_pointer(&json!({"suspended":false})), Ok(false));
        for status in [json!({}), json!({"suspended":true}), json!({"suspended":true,"temporary":false}),
                       json!({"stopped":true,"suspended":false})] {
            assert!(wait_for_pointer(&status).is_err());
        }
        assert_eq!(request_budget("frame", false, 25), 6);
        assert_eq!(request_budget("read", true, 20), 12);
        assert_eq!(request_budget("sequence", false, 25), 25);
    }

    #[test]
    fn windows_surface_supports_targeted_uia() {
        let tool = definition();
        assert_eq!(tool.name, "builtin:computer_use");
        assert_eq!(tool.kind, ToolKind::Execute);
        let ops = tool.parameters_schema["properties"]["op"]["enum"].as_array().unwrap();
        assert!(ops.contains(&json!("run")) && ops.contains(&json!("sequence")) && ops.contains(&json!("watch")));
        assert!(!ops.contains(&json!("shadow")) && !ops.contains(&json!("cdp")));
    }

    #[test]
    fn validate_before_dispatch() {
        let mut plan = json!({"op":"sequence","app":"chrome","steps":[
            {"action":"key","key":"ctrl+f"}, {"action":"type","text":"查找"}
        ]});
        let check = |plan: &Value| validate(&serde_json::from_value(plan.clone()).unwrap());
        assert!(check(&plan).is_ok());
        assert!(check(&json!({"goal":"打开 Gmail","app":"chrome"})).is_ok());
        assert!(check(&json!({"op":"run","goal":"滚动查看当前页面"})).is_ok());
        for invalid in [
            json!({"action":"type","text":"a\n"}),
            json!({"action":"key","key":"enter"}),
            json!({"action":"click","name":"x","window":1}),
            json!({"action":"type","text":"ok","app":"other"}),
            json!({"action":"watch"}),
        ] {
            plan["steps"][1] = invalid;
            assert!(check(&plan).is_err());
        }
        assert!(check(&json!({"op":"read"})).is_err());
        assert!(check(&json!({"op":"status"})).is_ok());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn embedded_driver_boots_without_mcp_and_reuses_session() {
        let tool = ComputerUseTool::new();
        for op in ["status", "list_apps", "status"] {
            let start = std::time::Instant::now();
            let result = tool.invoke(&json!({"op":op}).to_string(), Path::new(".")).await.unwrap();
            eprintln!("Windows computer_use {op} took {:?}", start.elapsed());
            assert!(result.ok, "{}", result.output);
            if op == "status" {
                assert!(result.output.contains("UI Automation"));
            }
        }
        let bad = tool.invoke(r#"{"op":"read","app":"__laji_missing_window__"}"#, Path::new(".")).await.unwrap();
        assert!(!bad.ok && bad.output.contains("no matching visible window"));
        assert_eq!(tool.session.lock().await.as_ref().unwrap().seq, 4);
    }

    // Run in the Windows release job. Target only our own disposable fixture,
    // never send global input, and keep the child tied to this test's lifetime.
    #[cfg(windows)]
    #[tokio::test]
    async fn read_a_real_uia_control_and_reject_a_stale_window() {
        let mut fixture = Command::new(locate().unwrap());
        fixture.creation_flags(0x08000000).args([
            "-NoProfile", "-NonInteractive", "-STA", "-Command",
            r#"
                $ErrorActionPreference = 'Stop'
                Add-Type -AssemblyName System.Windows.Forms
                $form = New-Object System.Windows.Forms.Form
                $form.Text = 'Laji UIA fixture'
                $button = New-Object System.Windows.Forms.Button
                $button.Text = 'LajiTestControl'
                $button.AccessibleName = 'LajiTestControl'
                $box = New-Object System.Windows.Forms.TextBox
                $box.AccessibleName = 'LajiTestField'
                $box.Top = 55
                $form.Controls.Add($box)
                $button.Add_Click({ $button.AccessibleName = 'LajiInvoked' })
                $form.Controls.Add($button)
                $form.Add_Shown({
                    [Console]::WriteLine($form.Handle.ToInt64())
                    [Console]::Out.Flush()
                })
                [System.Windows.Forms.Application]::Run($form)
            "#,
        ]);
        let mut child = fixture.stdin(Stdio::null()).stdout(Stdio::piped())
            .kill_on_drop(true).spawn().unwrap();
        let pid = child.id().unwrap().to_string();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let handle: i64 = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await.unwrap().unwrap().unwrap().trim().parse().unwrap();
        let tool = ComputerUseTool::new();
        let mut request = json!({"op":"get_app","app":pid});
        let info = tool.invoke(&request.to_string(), Path::new(".")).await.unwrap();
        assert!(info.ok && info.output.contains(&format!("[{handle}]")), "{}",info.output);
        request["op"] = json!("read");
        request["window"] = json!(handle);
        let read = tool.invoke(&request.to_string(), Path::new(".")).await.unwrap();
        assert!(read.ok && read.output.contains("LajiTestControl"), "{}",read.output);
        // A pause/resume between capture and dispatch must invalidate even a
        // geometrically identical window. No global input is sent by this test.
        let frame = tool.call_raw(&json!({
            "op":"frame", "app":pid, "window":handle, "max_edge":640
        })).await.unwrap();
        let revision = frame["frame_revision"].as_i64().unwrap();
        // Wrong page, stale title and expired document binding must all fail
        // before activation or UIA invocation, even when the HWND is valid.
        for (key, expected) in [("expected_page","E_TARGET_MISMATCH"),
            ("expected_window_title","E_TARGET_MISMATCH"),("source_binding","E_SOURCE_CHANGED")] {
            let mut guarded = json!({"op":"write","app":pid,"window":handle,
                "via":"uia","action":"click","name":"LajiTestControl"});
            guarded[key] = json!("missing-or-expired");
            let error = tool.call_raw(&guarded).await.unwrap_err();
            assert!(error.contains(expected), "{key}: {error}");
        }
        let stale_control = tool.call_raw(&json!({
            "op":"write", "app":pid, "window":handle, "frame_revision":revision+1,
            "via":"uia", "action":"click", "name":"LajiTestControl"
        })).await.unwrap_err();
        assert!(stale_control.contains("E_REOBSERVE"), "{stale_control}");
        // Reject stale frame geometry before touching even a named fixture control.
        let outdated = tool.call_raw(&json!({
            "op":"write", "app":pid, "window":handle, "frame_pid":child.id().unwrap(),
            "frame_bounds":[0,0,1,1], "action":"click", "name":"LajiTestControl"
        })).await.unwrap_err();
        assert!(outdated.contains("E_REOBSERVE"), "{outdated}");
        for (action, name) in [("set_value", "LajiTestField"), ("click", "LajiTestControl")] {
            let write = json!({"op":"write","app":pid,"window":handle,"via":"uia",
                "action":action,"name":name,"text":"Laji中文测试"});
            let result = tool.invoke(&write.to_string(), Path::new(".")).await.unwrap();
            assert!(result.ok, "{}", result.output);
        }
        let after = tool.invoke(&request.to_string(), Path::new(".")).await.unwrap();
        assert!(after.output.contains("LajiInvoked"), "{}", after.output);
        child.kill().await.unwrap();
        let stale = tool.invoke(&request.to_string(), Path::new(".")).await.unwrap();
        assert!(!stale.ok && stale.output.contains("no matching visible window"));
    }
}
