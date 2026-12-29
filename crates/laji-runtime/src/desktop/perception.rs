//! Scoped observation and bounded foreground recovery. No write retries.
use super::*;

pub(super) async fn acquire(
    sink: &dyn DesktopActionSink,
    active_app: Option<&str>,
    prev_acted: bool,
    prev_navigated: bool,
    wait_for_change: Option<u64>,
    new_document: bool,
    region_target: Option<Value>,
    run_deadline: std::time::Instant,
) -> Result<Value, String> {
    // 1. 事件驱动抓取最新 1 帧低分辨率 JPEG + 结构化控件树（Vision + Grounded UI Tree）。
    let mut frame_req = json!({
        "op": "frame",
        "max_edge": 1024,
        "include_ui": true,
        "wait_change": prev_acted,
        "timeout_ms": if prev_navigated { 1200 } else { 400 },
        "settle_ms": if prev_navigated { 80 } else { 40 }
    });
    if prev_navigated {
        frame_req["navigation"] = json!(true);
    }
    if let Some(target) = region_target {
        frame_req["regional"] = json!(true);
        if !target.is_null() { frame_req["region_target"] = target; }
    }
    if let Some(timeout) = wait_for_change {
        frame_req["timeout_ms"] = json!(timeout);
        frame_req["settle_ms"] = json!(30);
    }
    if let Some(target) = active_app {
        frame_req["app"] = json!(target);
        frame_req["report_missing_window"] = json!(true);
    }
    let mut frame_result = sink.exec(frame_req.clone()).await;
    let mut refocused_once = false;
    let mut restored = None;
    let mut document_requested = false;
    for (attempt, delay) in [75, 150, 300, 600, 800, 900, 1200].into_iter().enumerate() {
        let missing = matches!(&frame_result, Ok(frame) if active_app.is_some() && frame["window_missing"] == true);
        let has_image = matches!(
            &frame_result,
            Ok(frame) if frame.get("jpeg").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
        );
        // Read/write separation: a captured background frame (`jpeg` present) is a valid
        // read-only observation even when `frontmost == false`. Only retry/refocus when
        // the window is missing or no frame image could be captured yet.
        let not_frontmost_without_frame =
            matches!(&frame_result, Ok(frame) if active_app.is_some() && frame["frontmost"] == false && !has_image);
        let retry = match &frame_result {
            Err(e) => !is_fatal_interrupt(e) && (e.contains("E_REOBSERVE")
                || (active_app.is_some() && can_launch_after_focus_error(e))),
            Ok(_) => not_frontmost_without_frame || missing,
        };
        if !retry || (attempt >= 5 && restored.is_none() && !missing) { break; }
        // Allow two observations for a popover closing or a cold launch.
        // Only a native, scoped missing-window report can authorize a reopen.
        if missing && (sink.resume_session() || sink.existing_tab().is_some()) {
            return Err("E_TARGET_MISMATCH".into());
        }
        let restore = missing && attempt >= 2 && restored.is_none();
        if (restore || (!missing && not_frontmost_without_frame && !refocused_once))
            && std::time::Instant::now() < run_deadline
        {
            if let (Ok(frame), Some(target)) = (&frame_result, active_app) {
                let anchor = FrameGeometry::from_value(frame);
                if let (Some(pid), Some(revision)) = (anchor.pid.filter(|p| *p > 0), anchor.revision) {
                    refocused_once = true;
                    let mut focus = motor::focus(target, Some(&anchor));
                    if restore {
                        restored = Some((pid, revision));
                        focus["restore_window"] = json!(true);
                        if new_document && anchor.frontmost && completion::is_editor(target) {
                            focus["new_document"] = json!(true);
                        }
                        focus["frame_pid"] = json!(pid);
                        sink.progress("应用正在运行，正在恢复窗口".into(), 0, 0);
                    }
                    match tokio::time::timeout(Duration::from_millis(500), sink.exec(focus)).await {
                        Ok(Ok(reply)) => {
                            document_requested = reply["new_document_requested"] == true;
                            sink.progress("窗口恢复调用已返回，继续抓帧".into(), 0, 0);
                        }
                        Ok(Err(e)) if is_fatal_interrupt(&e) || !e.contains("E_REOBSERVE") => return Err(e),
                        Ok(Err(_)) => {
                            sink.progress("窗口恢复需重观察，继续抓帧".into(), 0, 0);
                        }
                        Err(_) => {
                            tracing::warn!(target, restore, "desktop focus/restore timed out after 500ms; continuing with current frame");
                            sink.progress("窗口恢复 500ms 超时，继续抓帧".into(), 0, 0);
                        }
                    }
                }
            }
        }
        let pause = Duration::from_millis(if restore { 50 } else { delay });
        if run_deadline.saturating_duration_since(std::time::Instant::now()) <= pause { break; }
        tokio::time::sleep(pause).await;
        if std::time::Instant::now() >= run_deadline { break; }
        frame_req["wait_change"] = json!(false);
        frame_result = match tokio::time::timeout(Duration::from_millis(1500), sink.exec(frame_req.clone())).await {
            Ok(res) => {
                let ok = res.is_ok();
                let missing = res.as_ref().ok().is_some_and(|f| f["window_missing"] == true);
                sink.progress(format!("第 {} 次重抓帧：ok={ok} missing={missing}", attempt + 1), 0, 0);
                res
            }
            Err(_) => {
                sink.progress(format!("第 {} 次重抓帧：1500ms 超时", attempt + 1), 0, 0);
                Err("E_REOBSERVE · 抓取窗口帧超时。".into())
            }
        };
    }
    if let Ok(frame) = &frame_result {
        if frame["window_missing"] == true {
            return Err("目标应用正在运行，但未找到可操作的窗口，已停止以免误操作其他应用。".into());
        }
        if let Some((pid, revision)) = restored {
            let current = FrameGeometry::from_value(frame);
            if current.pid != Some(pid) || current.revision != Some(revision)
                || current.window.unwrap_or(0) <= 0 || !current.frontmost
            {
                return Err("E_REOBSERVE · 恢复窗口时目标进程或控制状态变化，未执行操作。".into());
            }
        }
    }
    let final_missing_image = matches!(
        &frame_result,
        Ok(frame) if active_app.is_some()
            && frame["frontmost"] == false
            && frame.get("jpeg").and_then(Value::as_str).is_none_or(str::is_empty)
    );
    if final_missing_image {
        frame_result = Err("E_REOBSERVE · 目标窗口未处于前台且暂未获取到画面".into());
    }
    if document_requested {
        if let Ok(frame) = &mut frame_result { frame["new_document_requested"] = json!(true); }
    }
    frame_result
}

/// Poll a known postcondition locally without spending a planner round per frame.
/// No queued command may cross this observation boundary.
pub(super) async fn until_label(
    sink:&dyn DesktopActionSink, mut frame:Value, name:&str, deadline:std::time::Instant,
) -> Result<Value,String> {
    let initial = FrameGeometry::from_value(&frame);
    let Some(pid) = initial.pid.filter(|pid|*pid>0) else {return Ok(frame)};
    if !initial.frontmost || initial.revision.is_none() || initial.window.unwrap_or(0)<=0 { return Ok(frame); }
    let until=deadline.min(std::time::Instant::now()+Duration::from_millis(1400));
    for delay in [80,160,280,440] {
        let pause=Duration::from_millis(delay);
        if controls::has_unique(&frame,name) || until.saturating_duration_since(std::time::Instant::now()) <= pause {break;}
        // A native invalidation may arrive during a non-streaming request or
        // before we subscribe. Always re-read identity and labels after waking.
        let token = frame["observation"].as_u64().filter(|v| *v > 0);
        let mut events = token.and_then(|_|sink.scene_events());
        let wake = async {
            if let (Some(rx),Some(id)) = (&mut events, token) {
                if rx.wait_for(|last| *last >= id).await.is_ok() { return; }
            }
            std::future::pending::<()>().await
        };
        let _ = tokio::time::timeout(pause,wake).await;
        if std::time::Instant::now()>=until {break;}
        let next=sink.exec(initial.bind_revision(json!({"op":"frame","app":pid.to_string(),
            "include_ui":true,"max_edge":1024,"wait_change":false}))).await?;
        let observed=FrameGeometry::from_value(&next);
        if !observed.frontmost || observed.pid!=initial.pid || observed.revision!=initial.revision {
            return Err("E_REOBSERVE 等待期间窗口或控制权限发生变化，未执行后续指令".into());
        }
        frame=next;
        if !initial.same_window(&observed) {break;}
    }
    Ok(frame)
}

// Shorten visual settling only after an explicit native readback. Never
// shorten a mixed batch with a navigation, click or key command.
pub(super) fn field_wait(batch: &[StreamAction], verified:bool) -> Option<u64> {
    (verified && !batch.is_empty() && batch.iter().all(|a| matches!(a,
        StreamAction::Fill{..}|StreamAction::Type(_)|StreamAction::Append(_)))).then_some(100)
}

#[test]
fn only_verified_fields_get_short_change_wait() {
    let field = StreamAction::Fill {name:"label".into(),value:"text".into(),point:Some((1.,2.))};
    assert_eq!(field_wait(&[],true),None);
    assert_eq!(field_wait(std::slice::from_ref(&field),true),Some(100));
    assert_eq!(field_wait(&[field,StreamAction::Key("enter".into())],true),None);
    assert_eq!(field_wait(&[StreamAction::Type("text".into())],false),None);
    assert_eq!(field_wait(&[StreamAction::Type("text".into())],true),Some(100));
}

// One local event-driven wait for a visible, moving native progress indicator.
// Avoid polling the planner for loading animations or waiting on permanent bars.
pub(super) async fn settle_loading(
    sink:&dyn DesktopActionSink, frame:Value, deadline:std::time::Instant,
) -> Result<Value,String> {
    let anchor = FrameGeometry::from_value(&frame);
    if frame["loading"] != true || frame["changed"] != true || !anchor.frontmost
        || anchor.window.unwrap_or(0)<=0 || anchor.pid.unwrap_or(0)<=0 || anchor.revision.is_none()
        || frame["frame_timing"]["stable_ms"].as_u64().unwrap_or(u64::MAX) >= 120
        || deadline.saturating_duration_since(std::time::Instant::now()) < Duration::from_millis(250)
    { return Ok(frame); }
    let request = anchor.bind_revision(json!({"op":"frame","app":anchor.pid.unwrap().to_string(),
        "include_ui":true,"max_edge":1024,"wait_change":true,"timeout_ms":200,"settle_ms":50}));
    let next = sink.exec(request).await?;
    let current = FrameGeometry::from_value(&next);
    // A new same-app dialog is valid input for replanning. Action and
    // completion checks still require the original window identity.
    if !current.frontmost || current.pid != anchor.pid || current.revision != anchor.revision
        || current.window.unwrap_or(0) <= 0 {
        return Err("E_REOBSERVE 加载时窗口身份或控制状态变化，未继续执行。".into());
    }
    Ok(next)
}

#[tokio::test]
async fn loading_wait_once_and_recheck_authority() {
    struct Next(u64);
    #[async_trait::async_trait]
    impl DesktopActionSink for Next {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            assert_ne!(self.0,0);
            assert_eq!(req["op"],"frame");
            assert_eq!(req["frame_revision"],1);
            assert_eq!(req["timeout_ms"],200);
            Ok(json!({"pid":5,"frontmost":true,"window":8,"frame_revision":self.0}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let deadline = std::time::Instant::now()+Duration::from_secs(2);
    let mut frame = json!({"pid":5,"window":7,"frontmost":true,"frame_revision":1,
        "changed":true,"loading":true,"frame_timing":{"stable_ms":20}});
    assert_eq!(settle_loading(&Next(1),frame.clone(),deadline).await.unwrap()["window"],8);
    assert!(settle_loading(&Next(2),frame.clone(),deadline).await.unwrap_err().contains("E_REOBSERVE"));
    frame["frame_timing"]["stable_ms"] = json!(120);
    assert_eq!(settle_loading(&Next(0),frame.clone(),deadline).await.unwrap(),frame);
}
