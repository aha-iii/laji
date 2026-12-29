//! The sole action dispatcher. Planners and scene observers never post input.
use super::*;

pub(super) fn web_target(target: &str) -> bool {
    target.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || target.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"))
}

// Only bind a URL to a handler positively identified by the native driver.
// Legacy drivers return no evidence. Observe the actual foreground in that case.
fn opened_app(target: &str, reply: &Value) -> Result<Option<String>, String> {
    if !web_target(target) {
        return Ok(Some(target.to_owned()));
    }
    match reply["target_frontmost"].as_bool() {
        None => Ok(None),
        Some(true) if reply["front_pid"].as_i64().is_some_and(|pid| pid > 0)
            && reply["front_app"].as_str().is_some_and(|app| !app.is_empty()) =>
            Ok(reply["front_app"].as_str().map(str::to_owned)),
        _ => Err("E_OPEN_UNCONFIRMED 已请求打开网址，但无法确认目标浏览器已置前，已停止重复打开。".into()),
    }
}

#[test]
fn url_open_requires_verified_handler() {
    let url = "HTTPS://example.org";
    let mut reply = json!({"front_app":"chrome","front_pid":12});
    assert_eq!(opened_app(url,&reply).unwrap(), None);
    reply["target_frontmost"] = json!(false);
    assert!(opened_app(url,&reply).is_err());
    reply["target_frontmost"] = json!(true);
    assert_eq!(opened_app(url,&reply).unwrap().as_deref(), Some("chrome"));
    reply["front_pid"] = json!(0);
    assert!(opened_app(url,&reply).is_err());
}

pub(super) fn focus(app: &str, anchor: Option<&FrameGeometry>) -> Value {
    let mut req = json!({"op":"write", "action":"focus", "app":app});
    if let Some(rev) = anchor.and_then(|frame| frame.revision) {
        req["frame_revision"] = json!(rev);
    }
    req
}

impl Observer {
    pub(super) async fn execute_stream_action(
        &self,
        act: &StreamAction,
        active_app: &mut Option<String>,
        geom: &FrameGeometry,
        sink: &dyn DesktopActionSink,
    ) -> Result<String, String> {
        self.dispatch_checked(act, active_app, geom, sink, false).await
    }

    pub(super) async fn dispatch_checked(
        &self,
        act: &StreamAction,
        active_app: &mut Option<String>,
        geom: &FrameGeometry,
        sink: &dyn DesktopActionSink,
        require_empty: bool,
    ) -> Result<String, String> {
        self.dispatch_guarded(act,active_app,geom,sink,require_empty,None).await
    }

    pub(super) async fn dispatch_guarded(
        &self, act:&StreamAction, active_app:&mut Option<String>, geom:&FrameGeometry,
        sink:&dyn DesktopActionSink, require_empty:bool, button:Option<&str>,
    ) -> Result<String,String> {
        let target_app = active_app
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| (!geom.app.is_empty()).then_some(geom.app.as_str()));
        // Read/write separation: reading (`op: frame`) works on background windows that provide
        // a valid `CGWindowID` frame. Only foreground input actions raise the target window,
        // and then require a fresh observation before dispatching global input.
        let needs_foreground = matches!(
            act,
            StreamAction::Click { .. }
                | StreamAction::ClickLabel(_)
                | StreamAction::Navigate(_)
                | StreamAction::SwitchTab(_)
                | StreamAction::Hover { .. }
                | StreamAction::Drag { .. }
                | StreamAction::Fill { .. }
                | StreamAction::Append(_)
                | StreamAction::Type(_)
                | StreamAction::TypeFact(_)
                | StreamAction::Key(_)
                | StreamAction::Scroll { .. }
        );
        if needs_foreground && !geom.frontmost {
            if let Some(app) = target_app {
                sink.exec(focus(app, Some(geom))).await?;
            }
            return Err("E_REOBSERVE · 目标窗口之前未处于前台，已唤至前台，请确认当前画面后再操作。".into());
        }
        match act {
            StreamAction::Open(target) => {
                let reply = sink.exec(geom.bind_revision(json!({"op": "open", "app": target}))).await?;
                *active_app = opened_app(target, &reply)?;
                Ok(format!("OPEN {target}"))
            }
            StreamAction::CdpClick(index) => {
                let req = geom.bind_revision(json!({
                    "op": "cdp",
                    "action": "click",
                    "pid": geom.pid,
                    "app": geom.app,
                    "index": index,
                }));
                let reply = sink.exec(req).await?;
                if reply["enabled"].as_bool() == Some(false) {
                    return Err("E_CDP_DISABLED · 调试端口未开启，改用坐标点击。".into());
                }
                Ok(format!("CDP_CLICK {index}"))
            }
            StreamAction::CdpType { index, text } => {
                let req = geom.bind_revision(json!({
                    "op": "cdp",
                    "action": "type",
                    "pid": geom.pid,
                    "app": geom.app,
                    "index": index,
                    "text": text,
                }));
                let reply = sink.exec(req).await?;
                if reply["enabled"].as_bool() == Some(false) {
                    return Err("E_CDP_DISABLED · 调试端口未开启，改用 CLICK+TYPE。".into());
                }
                Ok(format!("CDP_TYPE {index} ({} chars)", text.chars().count()))
            }
            StreamAction::Focus(app) => {
                if let Err(e) = sink.exec(focus(app, Some(geom))).await {
                    if e.contains("E_REOBSERVE") && !is_fatal_interrupt(&e) {
                        *active_app = Some(app.clone());
                        return Err(e);
                    }
                    if is_fatal_interrupt(&e) || !can_launch_after_focus_error(&e) {
                        return Err(e);
                    }
                    // 应用未运行或找不到窗口时，自动启动该应用。
                    sink.exec(geom.bind_revision(json!({"op": "open", "app": app}))).await?;
                    *active_app = Some(app.clone());
                    return Ok(format!("OPEN {app} (auto-launched)"));
                }
                *active_app = Some(app.clone());
                Ok(format!("FOCUS {app}"))
            }
            StreamAction::Navigate(url) => {
                let app = target_app.unwrap_or("Google Chrome");
                sink.exec(geom.bind_write(json!({"op": "write", "app": app, "action": "navigate", "text": url}))).await?;
                Ok(format!("NAVIGATE {url}"))
            }
            StreamAction::SwitchTab(query) => {
                let app = target_app.unwrap_or(if cfg!(windows) { "chrome" } else { "Google Chrome" });
                sink.exec(geom.bind_write(json!({"op": "write", "app": app, "action": "switch_tab", "text": query}))).await?;
                Ok(format!("SWITCH_TAB {query}"))
            }
            StreamAction::Click { x, y, kind } => {
                let (sx, sy) = geom.map_norm(*x, *y);
                let mut req = json!({
                    "op": "write",
                    "action": if *kind == "click_at" { "click_at" } else { kind },
                    "x": sx,
                    "y": sy,
                    "via": "cursor"
                });
                if let Some(label) = button {
                    req["expected_button"] = json!(label);
                    if !geom.window_title.is_empty() {
                        req["expected_window_title"] = json!(geom.window_title);
                    }
                }
                if let Some(app) = target_app {
                    req["app"] = json!(app);
                }
                sink.exec(geom.bind_write(req)).await?;
                Ok(format!("{kind} ({x:.0},{y:.0}) -> ({sx:.0},{sy:.0})"))
            }
            StreamAction::Drag{x,y,to_x,to_y} => {
                if geom.revision.is_none() || geom.window.unwrap_or(0) <= 0 || geom.pid.unwrap_or(0) <= 0 {
                    return Err("E_REOBSERVE drag requires a bound window".into());
                }
                let (sx,sy) = geom.map_norm(*x,*y);
                let (tx,ty) = geom.map_norm(*to_x,*to_y);
                sink.exec(geom.bind_write(json!({"op":"write","action":"drag","via":"cursor",
                    "app":target_app,"x":sx,"y":sy,"to_x":tx,"to_y":ty}))).await?;
                Ok("DRAG dispatched, verify the next frame".into())
            }
            StreamAction::Hover { x, y } => {
                let (sx, sy) = geom.map_norm(*x, *y);
                let mut req = json!({"op": "write", "action": "hover", "x": sx, "y": sy});
                if let Some(app) = target_app {
                    req["app"] = json!(app);
                }
                sink.exec(geom.bind_write(req)).await?;
                Ok(format!("HOVER ({x:.0},{y:.0}) -> ({sx:.0},{sy:.0})"))
            }
            StreamAction::Fill {name,value,point} => {
                let (x,y) = point.ok_or("E_REOBSERVE missing field")?;
                if !geom.frontmost || geom.revision.is_none() || geom.window.unwrap_or(0) <= 0 || geom.pid.unwrap_or(0) <= 0 {
                    return Err("E_REOBSERVE field needs a foreground window".into());
                }
                let (x,y) = geom.map_norm(x,y);
                let result = sink.exec(geom.bind_write(json!({
                    "op":"write","action":"fill_empty","app":target_app,"name":name,
                    "x":x,"y":y,"text":value
                }))).await?;
                if result["verified"] != true { return Err("E_WRITE_UNCERTAIN".into()); }
                Ok(format!("FILL {name} verified"))
            }
            StreamAction::Type(text) | StreamAction::Append(text) => {
                let append = matches!(act, StreamAction::Append(_));
                if append && (!cfg!(target_os="macos") || require_empty || geom.revision.is_none()
                    || geom.window.unwrap_or(0) <= 0 || geom.pid.unwrap_or(0) <= 0) {
                    return Err("E_REOBSERVE 追加需要已绑定的前台文稿。".into());
                }
                let mut req = json!({"op": "write", "action": "type", "text": text});
                if let Some(app) = target_app {
                    req["app"] = json!(app);
                }
                if append { req["append"] = json!(true); }
                if require_empty { req["require_empty"] = json!(true); }
                match sink.exec(geom.bind_write(req)).await {
                    Err(e) if e.contains("type_unverified") || e.contains("回读不到新增字符") =>
                        return Err("E_WRITE_UNCERTAIN".into()),
                    Err(e) => return Err(e),
                    Ok(reply) if reply["verified"] == false || ((append || require_empty) && reply["verified"] != true) => return Err("E_WRITE_UNCERTAIN".into()),
                    Ok(_) => {}
                }
                Ok(format!("{} {} chars", if append {"APPEND"} else {"TYPE"}, text.chars().count()))
            }
            StreamAction::Key(chord) => {
                let key = if cfg!(windows) && chord=="cmd+n" && completion::is_editor(&geom.app) {
                    "ctrl+n"
                } else { chord.as_str() };
                let mut req = json!({"op": "write", "action": "key", "key": key});
                if let Some(app) = target_app {
                    req["app"] = json!(app);
                }
                sink.exec(geom.bind_write(req)).await?;
                Ok(format!("KEY {chord}"))
            }
            StreamAction::Scroll { x, y, dy } => {
                let mut req = json!({"op": "write", "action": "scroll", "dy": dy});
                if let (Some(nx), Some(ny)) = (x, y) {
                    let (sx, sy) = geom.map_norm(*nx, *ny);
                    req["x"] = json!(sx);
                    req["y"] = json!(sy);
                }
                if let Some(app) = target_app {
                    req["app"] = json!(app);
                }
                sink.exec(geom.bind_write(req)).await?;
                Ok(format!("SCROLL {dy}"))
            }
            StreamAction::Wait(ms) => {
                Ok(format!("WAIT for change up to {ms}ms"))
            }
            StreamAction::WaitFor(_) | StreamAction::Note(_) | StreamAction::TypeFact(_) | StreamAction::Verify | StreamAction::ClickLabel(_) | StreamAction::Done(_) | StreamAction::AskUser(_) | StreamAction::Blocked(_) => {
                unreachable!("terminal actions handled by caller")
            }
        }
    }
}


impl Observer {
    /// One local plan for literal, non-submitting form requests. Never hand
    /// partially executed input back to the model for an automatic retry.
    pub(super) async fn fill_fields(
        &self, fields: &[(&str,&str)], mut frame: Value, app: &mut Option<String>,
        sink: &dyn DesktopActionSink, deadline: std::time::Instant,
    ) -> Result<DesktopOutcome,String> {
        let initial = FrameGeometry::from_value(&frame);
        let summary = frame["ui_summary"].as_str().unwrap_or_default();
        let mut plan = controls::field_plan(fields,summary);
        if matches!(plan, Err(controls::Gate::Replan)) {
            if let Some(&(name,_)) = fields.iter().find(|(n,_)|controls::missing(summary,n)) {
                sink.progress("等待表单加载".into(),0,fields.len() as u32);
                frame = perception::until_label(sink,frame,name,deadline).await?;
                if !initial.same_window(&FrameGeometry::from_value(&frame)) {
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,"等待时目标窗口已改变，未填写。"));
                }
                plan = controls::field_plan(fields,frame["ui_summary"].as_str().unwrap_or_default());
            }
        }
        let actions = match plan {
            Ok(actions) => actions,
            Err(controls::Gate::Confirm) => return Ok(DesktopOutcome::new(
                DesktopStatus::NeedsInput,"敏感操作需要确认，尚未填写。")),
            Err(_) => return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                "无法唯一定位全部指定字段，尚未填写。")),
        };
        let count = actions.len();
        for (index, action) in actions.iter().enumerate() {
            if std::time::Instant::now() >= deadline {
                return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
                    format!("时间预算已用完，已核对 {index}/{count} 个字段。")));
            }
            sink.progress(format!("填写并核对第 {} 个字段",index+1),index as u32+1,count as u32);
            match self.execute_stream_action(action,app,&initial,sink).await {
                Ok(_) => {}
                Err(e) if is_fatal_interrupt(&e) => return Err(e),
                Err(e) if e.contains("E_FIELD_NOT_EMPTY") => return Ok(DesktopOutcome::new(
                    DesktopStatus::NeedsInput,format!("已核对 {index}/{count} 个字段。下一字段已有不同内容，未覆盖，后续字段未填写。"))),
                Err(e) if e.contains("E_WRITE_UNCERTAIN") => return Ok(DesktopOutcome::new(
                    DesktopStatus::NeedsInput,format!("已核对 {index}/{count} 个字段。下一项无法确认写入结果，已暂停，勿重复填写。"))),
                Err(e) => return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                    format!("已核对 {index}/{count} 个字段，后续操作已取消（{e}）。"))),
            }
        }
        Ok(DesktopOutcome::new(DesktopStatus::Completed,format!("已填写并逐项回读核对 {count} 个字段。")))
    }
}
