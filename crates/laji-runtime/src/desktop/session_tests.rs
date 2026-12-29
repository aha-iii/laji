use super::*;
use crate::mock_model::{MockModelClient, MockStep};
use std::sync::Mutex;


// Validate the seam between independent CU calls, including fresh native identity.
struct SessionDriver {
    resume: bool,
    title: &'static str,
    calls: Mutex<Vec<Value>>,
}

impl SessionDriver {
    fn new(resume: bool, title: &'static str) -> Self {
        Self { resume, title, calls: Mutex::default() }
    }
}

#[async_trait::async_trait]
impl DesktopActionSink for SessionDriver {
    fn resume_session(&self) -> bool { self.resume }
    fn progress(&self, _: String, _: u32, _: u32) {}
    async fn exec(&self, req: Value) -> Result<Value, String> {
        self.calls.lock().unwrap().push(req.clone());
        if req["action"] == "focus" { return Ok(json!({})); }
        assert_eq!(req["op"], "frame");
        Ok(json!({"app":"chrome","frontmost":true,"pid":33,"window":44,"frame_revision":17,
            "window_title":self.title,"logical_w":1000,"logical_h":1000,"jpeg":"eA=="}))
    }
}

#[tokio::test]
async fn continuation_requires_fresh_confirmation_and_does_not_leak_to_new_goals() {
    let client = Arc::new(MockModelClient::new(["DONE first-progress","DONE next-progress","DONE unrelated"]
        .into_iter().map(|s| vec![MockStep::Text(s.into())]).collect()));
    let mut cfg = ModelConfig::direct("test", "default", "");
    cfg.supports_vision = true;
    let service = session_observer(client.clone(), &[], &cfg, MediaLimits::default(), None).unwrap();
    let page = "Report - Google Chrome";
    let start = SessionDriver::new(false, page);
    let resumed = SessionDriver::new(true, page);
    let missing = service.run_task("inspect", None, 3, &resumed).await.unwrap();
    assert_eq!(missing.desktop_status, DesktopStatus::Blocked);
    assert!(resumed.calls.lock().unwrap().is_empty());
    let first = service.run_task("inspect Report", Some("chrome"), 3, &start).await.unwrap();
    assert_eq!(first.desktop_status, DesktopStatus::Completed);
    let next = service.run_task("inspect again", None, 3, &resumed).await.unwrap();
    assert_eq!(next.desktop_status, DesktopStatus::Completed);
    assert!(next.driver_ms.contains_key("session_revalidated"));
    assert!(client.seen.lock().unwrap()[1][1].content.contains("first-progress"));
    assert_eq!(resumed.calls.lock().unwrap()[0]["launch"], false);
    assert_eq!(resumed.calls.lock().unwrap()[0]["existing_tab"], "Report");
    let stale = SessionDriver::new(true, "Different - Google Chrome");
    let rejected = service.run_task("recheck", None, 3, &stale).await.unwrap();
    assert_eq!(rejected.desktop_status, DesktopStatus::NeedsInput);
    assert_eq!(client.seen.lock().unwrap().len(), 2);
    service.run_task("inspect something else", Some("chrome"), 3, &start).await.unwrap();
    assert!(!client.seen.lock().unwrap()[2][1].content.contains("first-progress"));
}

#[tokio::test]
async fn only_last_paired_success_can_restore_a_tab_across_runs() {
    let call = |id:&str| ChatMessage::assistant_with_tools("",vec![laji_core::ToolCallRecord {
        id:id.into(), name:"builtin:computer_use".into(), arguments_json:"{}".into(),
    }]);
    let result = json!({"desktop_status":"completed","summary":"observed-report",
        "resume_target":{"app":"chrome","existing_tab":"Report"}}).to_string();
    let mut messages = vec![call("a"),ChatMessage::tool_result("a",&result)];
    let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("DONE ok".into())]]));
    let mut cfg = ModelConfig::direct("test", "default", "");
    cfg.supports_vision = true;
    let service = session_observer_with_history(&messages,client.clone(),&[],&cfg,MediaLimits::default(),None).unwrap();
    let driver = SessionDriver::new(true, "Report - Google Chrome");
    let outcome = service.run_task("inspect", None, 3, &driver).await.unwrap();
    assert_eq!(outcome.desktop_status,DesktopStatus::Completed);
    assert_eq!(driver.calls.lock().unwrap()[0]["existing_tab"],"Report");
    assert!(client.seen.lock().unwrap()[0][1].content.contains("observed-report"));
    messages.push(call("b"));
    assert!(session::Checkpoint::from_history(&messages).is_none());
    messages.push(ChatMessage::tool_result("b",&result.replace("completed","paused")));
    assert!(session::Checkpoint::from_history(&messages).is_none());
}

#[tokio::test]
async fn concurrent_cu_does_not_dispatch_or_close_an_active_session() {
    let mut cfg = ModelConfig::direct("test", "default", "");
    cfg.supports_vision = true;
    let service = observer(Arc::new(MockModelClient::new(vec![])),None,&cfg,MediaLimits::default(),None).unwrap();
    let _active = service.session.lock().await;
    let driver = SessionDriver::new(false,"Report");
    let error = service.run_task("inspect", None, 3, &driver).await.unwrap_err();
    assert_eq!(error,"E_DESKTOP_BUSY");
    assert!(driver.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn restored_window_needs_unique_live_title_and_never_reopens() {
    struct Windows(bool);
    #[async_trait::async_trait]
    impl DesktopActionSink for Windows {
        fn resume_session(&self) -> bool { true }
        fn progress(&self, _: String, _: u32, _: u32) {}
        async fn exec(&self, req: Value) -> Result<Value,String> {
            match req["op"].as_str() {
                Some("get_app") => {
                    let window = json!({"title":"Report","handle":44});
                    let windows = vec![window; if self.0 {2} else {1}];
                    Ok(json!({"pid":33,"windows":windows}))
                }
                Some("write") if !self.0 => {
                    assert_eq!(req["action"],"focus");
                    assert_eq!(req["launch"],false);
                    if cfg!(windows) { assert_eq!(req["window"],44); }
                    Ok(json!({}))
                }
                Some("frame") if !self.0 => Ok(json!({"frontmost":true,"app":"demo","window_title":"Report",
                    "pid":33,"window":44,"jpeg":"eA==","logical_w":1000,"logical_h":1000})),
                _ => panic!("unexpected dispatch {req}"),
            }
        }
    }
    let result = json!({"desktop_status":"completed","summary":"inspected",
        "resume_window":{"app":"demo","title":"Report"}}).to_string();
    let messages = [ChatMessage::assistant_with_tools("", vec![laji_core::ToolCallRecord {
        id:"a".into(),name:"builtin:computer_use".into(),arguments_json:"{}".into()
    }]), ChatMessage::tool_result("a",&result)];
    for duplicate in [true,false] {
        let mut cfg = ModelConfig::direct("test","default","");
        cfg.supports_vision = true;
        let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("DONE verified".into())]]));
        let service = session_observer_with_history(&messages,client,&[],&cfg,MediaLimits::default(),None).unwrap();
        let out = service.run_task("inspect",None,3,&Windows(duplicate)).await.unwrap();
        assert_eq!(out.desktop_status,if duplicate { DesktopStatus::NeedsInput } else { DesktopStatus::Completed });
    }
}

struct Browser {
    changed: bool,
    calls: Mutex<Vec<Value>>,
}
#[async_trait::async_trait]
impl DesktopActionSink for Browser {
    async fn exec(&self, request: Value) -> Result<Value, String> {
        let mut calls = self.calls.lock().unwrap();
        let observed = calls.iter().any(|r| r["op"] == "frame");
        if observed && request["op"] == "write" && request["action"] != "focus" {
            assert_eq!(request["frame_revision"], 17);
            assert_eq!(request["frame_pid"], 33);
        }
        calls.push(request.clone());
        if request["op"] == "discover_tabs" { return Ok(json!({"titles":["Report","Private"]})); }
        if request["op"] != "frame" { return Ok(json!({})); }
        Ok(json!({"app":"chrome","frontmost":true,"pid":33,"window":44,"frame_revision":17,
            "logical_w":1000,"logical_h":1000,"jpeg":"eA==","changed":observed && self.changed,
            "ui_summary":"Button \"详情\" @ 234,300\nButton \"发送\" @ 512,604"}))
    }
    fn progress(&self, _:String, _:u32, _:u32) {}
}
#[tokio::test]
async fn blocked_browser_search_is_bounded_and_read_only() {
    for (goal, plans) in [("inspect Report",2), ("inspect Unknown",1)] {
        let (status,calls,count) = run(goal,&["BLOCKED page missing","BLOCKED still missing"],false).await;
        assert_eq!(status,DesktopStatus::Blocked);
        assert_eq!(count,plans);
        assert_eq!(calls.iter().filter(|r| r["op"]=="discover_tabs").count(),1);
        assert!(calls.iter().all(|r| r["op"]=="frame" || r["op"]=="discover_tabs" || r["action"]=="focus"));
    }
}

#[tokio::test]
async fn named_tab_miss_never_launches_and_records_only_error_code() {
    struct Missing;
    #[async_trait::async_trait]
    impl DesktopActionSink for Missing {
        fn existing_tab(&self) -> Option<&str> { Some("Report") }
        async fn exec(&self, req:Value) -> Result<Value,String> {
            assert_eq!(req["existing_tab"],"Report");
            assert_eq!(req["action"],"focus");
            assert_eq!(req["launch"],false);
            Err("E_TAB_NOT_FOUND private-name".into())
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let mut cfg=ModelConfig::direct("test","default","");
    cfg.supports_vision=true;
    let observer=session_observer(Arc::new(MockModelClient::new(vec![])), &[], &cfg, MediaLimits::default(), None).unwrap();
    let out=observer.run_task("inspect",Some(if cfg!(windows) { "chrome.exe" } else { "chrome" }),3,&Missing).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Blocked);
    assert_eq!(out.driver_ms["error_focus_missing_tab"].len(),1);
    assert!(!out.driver_ms.keys().any(|k| k.contains("private")));
}

async fn run(goal:&str, replies:&[&str], changed:bool) -> (DesktopStatus,Vec<Value>,usize) {
    let client = Arc::new(MockModelClient::new(replies.iter().map(|s|
        vec![MockStep::Text(s.to_string())]).collect()));
    let mut cfg = ModelConfig::direct("test","default","");
    cfg.supports_vision=true;
    let mut judge=cfg.clone();
    judge.profile="desktop-decide".into();
    let observer=session_observer(client.clone(), &[judge], &cfg, MediaLimits::default(), None).unwrap();
    let browser=Browser {changed,calls: Mutex::new(Vec::new())};
    let outcome=observer.run_task(goal,Some("chrome"),3,&browser).await.unwrap();
    let count=client.seen.lock().unwrap().len();
    (outcome.desktop_status,browser.calls.into_inner().unwrap(),count)
}

#[tokio::test]
async fn unchanged_browser_cannot_loop_between_focus_url_and_open() {
    let url = "OPEN https://www.google.com";
    let (status, calls, _) = run("帮我打开 Google", &[url, "FOCUS https://www.google.com", url], false).await;
    assert_eq!(status, DesktopStatus::NeedsInput);
    assert_eq!(calls.iter().filter(|r| r["op"]=="open").count(), 2);
    assert!(!calls.iter().any(|r| r["action"]=="focus" && r["app"]=="https://www.google.com"));
}

#[tokio::test]
async fn single_page_requires_change_and_no_planner() {
    for changed in [true,false] {
        let (status,calls,models)=run("在 Chrome 向下翻一页",&[],changed).await;
        assert_eq!(models,0);
        assert_eq!(calls.len(),4);
        assert_eq!(calls[2]["key"],"pagedown");
        assert_eq!(calls[3]["wait_change"],true);
        assert_eq!(status,if changed {DesktopStatus::Completed} else {DesktopStatus::Blocked});
    }
}

#[tokio::test]
async fn local_navigation_rechecks_wait_without_retrying_enter() {
    for result in ["WAIT","READY","READY; TYPE private"] {
        let (status,calls,models)=run("Chrome 访问 https://example.org/A",&[result],true).await;
        assert_eq!(models,1);
        assert_eq!(calls.len(),if result=="WAIT" {5} else {4});
        assert!(calls[3..].iter().all(|r| r["op"]=="frame"));
        assert_eq!(calls[2]["action"],"navigate");
        assert_eq!(calls[2]["text"],"https://example.org/A");
        assert_eq!(status,if result=="READY" {DesktopStatus::Completed} else {DesktopStatus::Blocked});
    }
}

#[tokio::test]
async fn label_and_risky_coordinate_share_the_same_gate() {
    let (status,calls,_)=run("打开详情",&["CLICK_LABEL 详情\n","DONE ok"],true).await;
    assert_eq!(status,DesktopStatus::Completed);
    assert_eq!(calls[2]["x"],234.0);
    for line in ["CLICK_LABEL 发送","CLICK 512 604","KEY Ctrl+Return"] {
        let (status,calls,_)=run("检查内容",&[line],true).await;
        assert_eq!(status,DesktopStatus::NeedsInput);
        assert_eq!(calls.len(),2);
    }
}

#[tokio::test(start_paused = true)]
async fn wait_uses_the_next_frame_instead_of_a_second_sleep() {
    let start=tokio::time::Instant::now();
    let (status,calls,_)=run("看页面",&["WAIT 1400\nTYPE stale\n","DONE ready"],true).await;
    assert_eq!(status,DesktopStatus::Completed);
    assert_eq!(calls.len(),3);
    assert_eq!(calls[2]["timeout_ms"],1400);
    assert!(start.elapsed() < Duration::from_millis(300));
}

#[tokio::test]
async fn queued_reader_stops_when_dropped() {
    let (tx,rx)=tokio::sync::oneshot::channel::<()>();
    let stream=futures::stream::once(async move {
        let _hold=tx;
        futures::future::pending().await
    });
    let queue=pipeline::Pending::new(Box::pin(stream));
    tokio::task::yield_now().await;
    drop(queue);
    assert!(tokio::time::timeout(Duration::from_secs(1),rx).await.unwrap().is_err());
}

#[tokio::test]
async fn quick_judge_requires_a_new_frame_and_does_not_replay() {
    for (changed, verdict) in [(true,"READY"),(true,"UNKNOWN"),(false,"")] {
        let mut replies=vec!["CLICK_LABEL 详情\nVERIFY\nTYPE stale\n"];
        if changed { replies.push(verdict); }
        if verdict!="READY" { replies.push("BLOCKED not verified"); }
        let (status,calls,models)=run("展开详情",&replies,changed).await;
        assert_eq!(calls.len(),4);
        assert_eq!(calls[3]["op"],"frame");
        assert_eq!(models,replies.len());
        assert_eq!(status,if verdict=="READY" { DesktopStatus::Completed } else { DesktopStatus::Blocked });
    }
}

#[tokio::test]
async fn facts_survive_app_switch_and_more_than_twelve_actions_but_not_another_run() {
    let mut replies = vec![vec![MockStep::Text("NOTE email=contact@example.org\nFOCUS chrome\n".into())]];
    for _ in 0..13 {
        replies.push(vec![MockStep::Text("WAIT 100\n".into())]);
    }
    replies.push(vec![MockStep::Text("TYPE_FACT email\nASK_USER verify\n".into())]);
    replies.push(vec![MockStep::Text("TYPE_FACT email\n".into())]);
    let client = Arc::new(MockModelClient::new(replies));
    let mut cfg = ModelConfig::direct("test", "flash", "");
    cfg.supports_vision = true;
    let service = session_observer(client.clone(), &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed:true, calls:Mutex::new(Vec::new()) };
    let result = service.run_task("prepare", Some("wxwork"), 16, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::NeedsInput);
    assert_eq!(result.extracted["email"], "contact@example.org");
    assert_eq!(result.samples.len(), 15);
    assert!(result.samples.iter().all(|s| s.ttft_ms.is_some() && s.bucket == "unknown"));
    assert!(client.seen.lock().unwrap()[14][1].content.contains("contact@example.org"));
    assert_eq!(sink.calls.lock().unwrap().last().unwrap()["text"],"contact@example.org");
    let result = service.run_task("other", None, 1, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::Blocked);
    assert!(result.extracted.is_empty());
    assert!(!client.seen.lock().unwrap()[15][1].content.contains("contact@example.org"));
}

#[tokio::test]
async fn interrupted_stream_keeps_completed_facts_only() {
    let mut cfg = ModelConfig::direct("test", "flash", "");
    cfg.supports_vision = true;
    let client = Arc::new(MockModelClient::new(vec![vec![
        MockStep::Reasoning("private".into()),
        MockStep::Text("EXTRACT name=test\nNOTE email=unfinished".into()),
        MockStep::Truncated,
    ], vec![MockStep::Text("DONE verified".into())]]));
    let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed:true, calls:Mutex::new(Vec::new()) };
    let result = service.run_task("inspect", None, 2, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::Completed);
    assert_eq!(result.extracted.len(), 1);
    assert_eq!(result.extracted["name"], "test");
    assert_eq!(result.samples[0].bucket, "reasoning");
    assert!(!json!(result).to_string().contains("private"));
}

#[tokio::test(start_paused = true)]
async fn wecom_after_textedit_waits_for_window_without_replaying_focus() {
    #[derive(Default)]
    struct Launch(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Launch {
        async fn exec(&self, request: Value) -> Result<Value, String> {
            let mut calls = self.0.lock().unwrap();
            calls.push(request.clone());
            match calls.len() {
                1 => { assert_eq!(request["action"], "focus"); Err("target_not_found".into()) }
                2 => { assert_eq!(request["op"], "open"); Ok(json!({})) }
                3 | 4 => Err("E_REOBSERVE 窗口暂不可见".into()),
                5 => Ok(json!({"frontmost":false})),
                6 => Ok(json!({"app":"企业微信","frontmost":true,"pid":55,"window":66,
                    "logical_w":800,"logical_h":600,"jpeg":"eA=="})),
                _ => panic!("unexpected dispatch"),
            }
        }
        fn progress(&self, _:String, _:u32, _:u32) {}
    }
    let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("DONE checked".into())]]));
    let mut cfg = ModelConfig::direct("test", "launch", "");
    cfg.supports_vision = true;
    let service = observer(client, Some(&cfg), &cfg, MediaLimits::default(), None).unwrap();
    let sink = Launch::default();
    let start = tokio::time::Instant::now();
    let out = service.run_task("在企业微信中查联系人，然后切换到 Chrome", None, 1, &sink).await.unwrap();
    // The launch succeeded, but the mock never switched to Chrome.
    assert_eq!(out.desktop_status, DesktopStatus::Blocked);
    let calls = sink.0.into_inner().unwrap();
    assert!(calls.iter().all(|r| r["app"] == if cfg!(windows) {"wxwork"} else {"com.tencent.WeWorkMac"}));
    assert!(calls[2..].iter().all(|r| r["op"] == "frame"));
    assert!(start.elapsed() >= Duration::from_millis(525));
}

#[tokio::test]
async fn recover_without_replaying_acknowledged_input_or_flushing_partial_lines() {
    let mut cfg = ModelConfig::direct("test", "flash", "");
    cfg.supports_vision = true;
    let client = Arc::new(MockModelClient::new(vec![
        vec![MockStep::Text("NOTE email=test@example.org\nTYPE_FACT email\nKEY ent".into()), MockStep::Truncated],
        vec![MockStep::Text("TYPE_FACT email\nKEY enter\n".into())],
        vec![MockStep::Text("DONE verified".into())],
    ]));
    let service = session_observer(client.clone(), &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed:true, calls:Mutex::new(Vec::new()) };
    let result = service.run_task("prepare", None, 3, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::Completed);
    assert_eq!(result.extracted["email"], "test@example.org");
    assert!(client.seen.lock().unwrap()[1][1].content.contains("Stream interrupted"));
    let calls = sink.calls.into_inner().unwrap();
    assert_eq!(calls.iter().map(|r| r["op"].as_str().unwrap()).collect::<Vec<_>>(),
        ["frame","write","frame","frame"]);
    assert_eq!(calls[1]["text"], "test@example.org");
}

#[tokio::test(start_paused = true)]
async fn planner_recovery_is_bounded_and_preserves_user_control() {
    for (first, expected, frames) in [
        (vec![MockStep::Reasoning("thinking".into()),MockStep::Truncated], DesktopStatus::Completed, 2),
        (vec![MockStep::FailRetryable("temporary".into())], DesktopStatus::Completed, 2),
        (vec![MockStep::SlowText {delay:Duration::from_secs(20),text:"TYPE stale".into()}], DesktopStatus::Completed, 2),
        (vec![MockStep::Fail("unauthorized".into())], DesktopStatus::Failed, 1),
        (vec![MockStep::Text("ASK_USER confirm\n".into()),MockStep::Truncated], DesktopStatus::NeedsInput, 1),
        (vec![MockStep::Text("TYPE unfinished".into()),MockStep::Truncated], DesktopStatus::Blocked, 3),
    ] {
        let mut cfg = ModelConfig::direct("test", "flash", "");
        cfg.supports_vision = true;
        let mut replies = vec![first];
        if frames == 3 { replies.extend((0..3).map(|_|vec![MockStep::Truncated])); }
        replies.push(vec![MockStep::Text("DONE verified".into())]);
        let client = Arc::new(MockModelClient::new(replies));
        let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
        let sink = Browser {changed:true,calls:Mutex::new(Vec::new())};
        let result = service.run_task("inspect", None, 6, &sink).await.unwrap();
        assert_eq!(result.desktop_status, expected);
        let calls = sink.calls.into_inner().unwrap();
        assert_eq!(calls.len(), frames);
        assert!(calls.iter().all(|r|r["op"]=="frame"));
    }
}

#[tokio::test]
async fn tenth_round_reasoning_cutoff_resumes_in_browser_with_contact_fact() {
    let mut cfg = ModelConfig::direct("test", "flash", "");
    cfg.supports_vision = true;
    let text = |s: &str| vec![MockStep::Text(s.into())];
    let mut replies: Vec<_> = (0..6).map(|_| text("WAIT 100\n")).collect();
    replies.extend([
        text("NOTE email=test@example.org\nFOCUS chrome\n"),
        text("WAIT 100\n"),
        text("CLICK 131 218\nWAIT 100\n"),
        vec![MockStep::Reasoning("thinking".into()), MockStep::Truncated],
        text("CLICK 131 218\nTYPE wrong\n"),
        text("TYPE_FACT email\n"),
        text("ASK_USER review draft"),
    ]);
    let client = Arc::new(MockModelClient::new(replies));
    let service = session_observer(client.clone(), &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser {changed:true,calls:Mutex::new(Vec::new())};
    let result = service.run_task("prepare draft only", Some("wxwork"), 16, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::NeedsInput);
    assert!(client.seen.lock().unwrap()[10][1].content.contains("test@example.org"));
    let calls = sink.calls.into_inner().unwrap();
    let writes: Vec<_> = calls.iter().filter(|r| r["op"]=="write").collect();
    assert_eq!(writes.len(), 4);
    assert_eq!(writes[0]["app"], "wxwork");
    assert_eq!(writes[1]["app"], "chrome");
    assert_eq!(writes[2]["action"], "click_at");
    assert_eq!(writes[3]["app"], "chrome");
    assert_eq!(writes[3]["text"], "test@example.org");
}

#[tokio::test(start_paused = true)]
async fn reasoning_only_deadline_reobserves_once_and_discards_stale_output() {
    let slow = |text: &str, seconds| MockStep::SlowText {
        delay: Duration::from_secs(seconds), text: text.into()
    };
    let client = Arc::new(MockModelClient::new(vec![
        vec![MockStep::Reasoning("...".into()), slow("TYPE stale\n", 12)],
        vec![MockStep::Reasoning("...".into()), slow("DONE verified", 9)],
    ]));
    let mut cfg = ModelConfig::direct("test", "reasoner", "");
    cfg.supports_vision = true;
    let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed: true, calls: Mutex::new(Vec::new()) };
    let start = tokio::time::Instant::now();
    let out = service.run_task("inspect", None, 4, &sink).await.unwrap();
    assert_eq!(out.desktop_status, DesktopStatus::Completed);
    assert_eq!(start.elapsed(), Duration::from_secs(17));
    let calls = sink.calls.into_inner().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().all(|r|r["op"]=="frame"));
}

#[tokio::test(start_paused = true)]
async fn first_text_deadline_stops_at_partial_command() {
    let client = Arc::new(MockModelClient::new(vec![vec![
        MockStep::Reasoning("...".into()), MockStep::Text("DONE ".into()),
        MockStep::SlowText {delay:Duration::from_secs(9), text:"verified".into()},
    ]]));
    let mut cfg = ModelConfig::direct("test", "reasoner", "");
    cfg.supports_vision = true;
    let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed: true, calls: Mutex::new(Vec::new()) };
    let out = service.run_task("inspect", None, 3, &sink).await.unwrap();
    assert_eq!(out.desktop_status, DesktopStatus::Completed);
    assert_eq!(sink.calls.into_inner().unwrap().len(), 1);
}

struct NativeWindow {
    calls: Mutex<Vec<Value>>,
    scene: Result<bool, String>,
    verified: bool,
}
#[async_trait::async_trait]
impl DesktopActionSink for NativeWindow {
    async fn exec(&self, req:Value) -> Result<Value,String> {
        self.calls.lock().unwrap().push(req.clone());
        if req["probe"] == true {
            assert_eq!(req["frame_pid"], 33);
            assert_eq!(req["frame_revision"], 17);
            return self.scene.clone().map(|changed|json!({"scene_changed":changed}));
        }
        if req["op"] == "frame" {
            return Ok(json!({"app":"demo","frontmost":true,"pid":33,"window":44,
                "frame_revision":17,"logical_w":1000,"logical_h":1000,
                "jpeg":"eA==","supports_probe":true,"changed":true,
                "ui_summary":"TextField \"Recipient\" @ 11,12\nEdit \"Subject\" @ 70,91"}));
        }
        assert_eq!(req["action"], "fill_empty");
        assert_eq!(req["frame_pid"], 33);
        Ok(json!({"verified":self.verified}))
    }
    fn progress(&self,_:String,_:u32,_:u32) {}
}

#[tokio::test(start_paused=true)]
async fn probe_changes_cancel_pending_input_and_respect_takeover() {
    for (scene,status) in [(Ok(true),DesktopStatus::Completed),(Err("E_USER_PAUSED".into()),DesktopStatus::Paused)] {
        let sink = NativeWindow {calls:Mutex::new(Vec::new()),scene,verified:true};
        let client=Arc::new(MockModelClient::new(vec![
            vec![MockStep::SlowText{delay:Duration::from_secs(2),text:"TYPE stale\n".into()}],
            vec![MockStep::Text("DONE checked".into())],
        ]));
        let mut cfg=ModelConfig::direct("test","probe","");
        cfg.supports_vision=true;
        let service=observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
        let start=tokio::time::Instant::now();
        let result=service.run_task("inspect",None,3,&sink).await.unwrap();
        assert_eq!(result.desktop_status,status);
        assert!(start.elapsed()<Duration::from_secs(1));
        let calls=sink.calls.into_inner().unwrap();
        assert_eq!(calls[1]["probe"],true);
        assert!(calls.iter().all(|r|r["op"]=="frame"));
    }
}

#[tokio::test(start_paused=true)]
async fn verified_fields_batch_then_delegate_only_to_read_only_judge() {
    for verified in [true,false] {
        let sink = NativeWindow {calls:Mutex::new(Vec::new()),scene:Ok(false),verified};
        let client=Arc::new(MockModelClient::new(vec![
            vec![MockStep::SlowText{delay:Duration::from_millis(850),
                text:"FILL Recipient=test@example.org\nFILL Subject=Hello\n".into()}],
            vec![MockStep::Text("READY".into())],
        ]));
        let mut cfg=ModelConfig::direct("test","planner","");
        cfg.supports_vision=true;
        let mut judge=cfg.clone();
        judge.profile="desktop-decide".into();
        judge.model_id="judge".into();
        let service=session_observer(client,&[judge],&cfg,MediaLimits::default(),None).unwrap();
        let result=service.run_task("Fill the two visible fields",None,3,&sink).await.unwrap();
        let calls=sink.calls.into_inner().unwrap();
        assert_eq!(calls[1]["probe"],true);
        assert_eq!(calls[2]["x"],11.0);
        assert_eq!(calls[2]["text"],"test@example.org");
        assert_eq!(result.first_action_ack_ms.is_some(),verified);
        if verified {
            assert_eq!(calls[3]["text"],"Hello");
            assert_eq!(calls.len(),5);
            assert_eq!(result.desktop_status,DesktopStatus::Completed);
            assert_eq!(result.samples[1].model,"judge");
        } else {
            assert_eq!(calls.len(),3);
            assert_eq!(result.desktop_status,DesktopStatus::NeedsInput);
        }
    }
}

#[tokio::test]
async fn refocus_uses_native_write_and_does_not_hide_denial() {
    struct Lost(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Lost {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            self.0.lock().unwrap().push(req.clone());
            if req["op"]=="frame" {
                return Ok(json!({"frontmost":false,"pid":11,"frame_revision":37}));
            }
            assert_eq!(req["op"],"write");
            assert_eq!(req["action"],"focus");
            assert_eq!(req["frame_revision"],37);
            Err("E_APP_DENIED".into())
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let sink=Lost(Mutex::new(Vec::new()));
    let result=perception::acquire(&sink,Some("demo"),false,false,None,false,None,
        std::time::Instant::now()+Duration::from_secs(4)).await;
    assert_eq!(result.unwrap_err(),"E_APP_DENIED");
    assert_eq!(sink.0.into_inner().unwrap().len(),2);
}

#[test]
fn calibration_cannot_cross_credentials_or_override_manual_selection() {
    let mut cfg=ModelConfig::direct("test","primary","https://same.invalid");
    cfg.profile="auto-primary".into();
    cfg.supports_vision=true;
    let mut other=cfg.clone();
    other.profile="auto-candidate".into();
    other.model_id="synthetic-fast".into();
    evidence::calibrated(&other,vec![610,420,340]);
    assert!(dispatch::fast_profile(&[other.clone()],&cfg).is_some());
    other.api_key_env="OTHER_ACCOUNT".into();
    assert!(dispatch::fast_profile(&[other.clone()],&cfg).is_none());
    cfg.profile="manual".into();
    other.api_key_env=cfg.api_key_env.clone();
    assert!(!dispatch::sibling(&other,&cfg));
}

#[tokio::test(start_paused=true)]
async fn wait_for_uses_only_scoped_observations_and_drops_queued_keys() {
    #[derive(Default)]
    struct Loading(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Loading {
        async fn exec(&self, request: Value) -> Result<Value,String> {
            assert_eq!(request["op"],"frame");
            let mut calls = self.0.lock().unwrap();
            calls.push(request);
            if calls.len()>2 {
                assert_eq!(calls.last().unwrap()["app"], "42");
                assert_eq!(calls.last().unwrap()["frame_revision"], 17);
            }
            Ok(json!({"jpeg":"eA==","app":"browser","frontmost":true,"pid":42,"window":14,
                "logical_w":500,"logical_h":400,"frame_revision":17,
                "ui_summary": if calls.len()==4 {"Edit \"Search\" @ 51,24"} else {""}}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let client=Arc::new(MockModelClient::new(vec![
        vec![MockStep::Text("WAIT_FOR Search\nKEY enter\n".into())],
        vec![MockStep::Text("DONE verified".into())],
    ]));
    let mut cfg=ModelConfig::direct("test","planner","");
    cfg.supports_vision=true;
    let service=observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    let sink=Loading::default();
    let out=service.run_task("observe",None,2,&sink).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Completed);
    assert_eq!(out.first_action_ack_ms,None);
    assert_eq!(sink.0.into_inner().unwrap().len(),4);
    assert!(client.seen.lock().unwrap()[1][1].content.contains("Expected control appeared"));
}

#[tokio::test]
async fn invalid_fact_prefix_discards_tail_then_reuses_verified_key() {
    let (status, calls, rounds) = run("prepare draft", &[
        "NOTE email=person@example.org\nTYPE_FACT person\nKEY enter\n",
        "TYPE_FACT $EMAIL\n",
        "DONE verified\n",
    ], true).await;
    assert_eq!(rounds, 3);
    assert_eq!(status, DesktopStatus::Completed);
    let writes: Vec<_> = calls.iter().filter(|r| r["op"] == "write" && r["action"] != "focus").collect();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0]["text"], "person@example.org");
}

#[tokio::test]
async fn unresolved_fact_never_guesses_or_loops() {
    let (status, calls, rounds) = run("prepare draft", &[
        "NOTE email=person@example.org\nFILL Recipient=$unknown\nKEY enter\n",
        "TYPE_FACT person\nKEY enter\n",
    ], true).await;
    assert_eq!(rounds, 2);
    assert_eq!(status, DesktopStatus::Blocked);
    assert!(!calls.iter().any(|r| r["op"] == "write" && r["action"] != "focus"));
}

#[test]
fn model_followup_retains_facts_and_status_but_not_telemetry() {
    let make_call = |id: &str, name: &str| laji_core::ToolCallRecord {
        id: id.into(), name: name.into(), arguments_json: "{}".into(),
    };
    let output = json!({"desktop_status":"blocked", "summary":"inspect", "extracted":{"code":"A"},
                        "samples":[{"ttft_ms":4123}]}).to_string();
    let mut messages = [
        ChatMessage::assistant_with_tools("", vec![
            make_call("a", "builtin__computer_use"), make_call("b", "mcp:other:computer_use"),
        ]),
        ChatMessage::tool_result("a", &output),
        ChatMessage::tool_result("b", &output),
    ];
    assert!(compact_old_results(&mut messages, "continue") > 0);
    let data: Value = serde_json::from_str(&messages[1].content).unwrap();
    assert_eq!(data, json!({"desktop_status":"blocked", "summary":"inspect", "extracted":{"code":"A"}}));
    assert_eq!(messages[2].content, output);
}

#[tokio::test]
async fn review_uses_one_existing_round_then_resumes_fast_planning() {
    let mut cfg = ModelConfig::direct("test", "reasoner", "https://adapt.invalid");
    cfg.supports_vision = true;
    cfg.supports_reasoning = true;
    cfg.reasoning_budget_tokens = 2048;
    let client = Arc::new(MockModelClient::new([
        "NOTE code=abc\nCLICK_LABEL missing\n", "CLICK_LABEL missing\n",
        "CLICK_LABEL 详情\nTYPE stale\n", "DONE verified\n",
    ].into_iter().map(|s| vec![MockStep::Text(s.into())]).collect()));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let service = session_observer(client.clone(), &[], &cfg, MediaLimits::default(), Some(tx)).unwrap();
    let sink = Browser { changed: true, calls: Mutex::new(Vec::new()) };
    let outcome = service.run_task("inspect", Some("chrome"), 4, &sink).await.unwrap();
    assert_eq!(outcome.desktop_status, DesktopStatus::Completed);
    assert_eq!(outcome.samples.iter().map(|s| s.role.as_str()).collect::<Vec<_>>(),
        ["planner", "planner", "review", "planner"]);
    assert_eq!(outcome.extracted["code"], "abc");
    assert!(client.seen.lock().unwrap()[2][0].content.contains("Strategy review"));
    assert!(!client.seen.lock().unwrap()[3][0].content.contains("Strategy review"));
    for fast in [true, true, false, true] {
        let (model, _) = rx.try_recv().unwrap();
        assert_eq!(model.adapter.disable_thinking, fast);
        assert_eq!(model.supports_reasoning, !fast);
    }
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c| c["action"] == "click_at").count(), 1);
    assert!(!calls.iter().any(|c| c["action"] == "type"));
}

#[tokio::test]
async fn local_pages_verify_each_step_without_model_calls() {
    for (changed, expected) in [(true,3), (false,1)] {
        let (status, calls, models) = run("在 Chrome 向下翻三页", &[], changed).await;
        assert_eq!(models, 0);
        assert_eq!(status, if changed { DesktopStatus::Completed } else { DesktopStatus::Blocked });
        assert_eq!(calls.iter().filter(|c| c["key"] == "pagedown").count(), expected);
        assert_eq!(calls.iter().filter(|c| c["op"] == "frame").count(), expected + 1);
    }
    let (status, _, models) = run("向下翻三页后总结", &["ASK_USER clarify"], true).await;
    assert_eq!(status, DesktopStatus::NeedsInput);
    assert_eq!(models, 1);
}

#[tokio::test]
async fn revision_change_cancels_remaining_local_pages() {
    struct StopAfterOne(Browser);
    #[async_trait::async_trait]
    impl DesktopActionSink for StopAfterOne {
        async fn exec(&self, req: Value) -> Result<Value,String> {
            let mut value = self.0.exec(req).await?;
            if value["changed"] == true { value["frame_revision"] = json!(18); }
            Ok(value)
        }
        fn progress(&self, _: String, _: u32, _: u32) {}
    }
    let mut cfg = ModelConfig::direct("test", "model", "");
    cfg.supports_vision = true;
    let service = session_observer(Arc::new(MockModelClient::new(vec![])), &[], &cfg,
        MediaLimits::default(), None).unwrap();
    let sink = StopAfterOne(Browser { changed: true, calls: Mutex::new(Vec::new()) });
    let outcome = service.run_task("向上翻 4 页", Some("chrome"), 4, &sink).await.unwrap();
    assert_eq!(outcome.desktop_status, DesktopStatus::Blocked);
    assert_eq!(sink.0.calls.lock().unwrap().iter().filter(|c| c["key"] == "pageup").count(), 1);
}

#[tokio::test]
async fn recovery_does_not_replay_acknowledged_text_after_an_initial_click() {
    let mut cfg = ModelConfig::direct("test", "model", "");
    cfg.supports_vision = true;
    let client = Arc::new(MockModelClient::new(vec![
        vec![MockStep::Text("TYPE original\n".into()), MockStep::Truncated],
        vec![MockStep::Text("CLICK 220 440\nTYPE original\nKEY enter\n".into())],
        vec![MockStep::Text("ASK_USER check the field".into())],
    ]));
    let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed: true, calls: Mutex::new(Vec::new()) };
    let result = service.run_task("prepare", None, 3, &sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::NeedsInput);
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c| c["text"] == "original").count(), 1);
    assert_eq!(calls.iter().filter(|c| c["action"] == "click_at").count(), 1);
    assert!(!calls.iter().any(|c| c["action"] == "key"));
}

#[tokio::test]
async fn stalled_click_review_still_requires_confirmation() {
    let mut cfg = ModelConfig::direct("test", "model", "");
    cfg.supports_vision = true;
    cfg.supports_reasoning = true;
    let client = Arc::new(MockModelClient::new([
        "CLICK 210 310\n", "CLICK 210 310\n", "CLICK_LABEL 发送\nKEY return\n"
    ].into_iter().map(|t| vec![MockStep::Text(t.into())]).collect()));
    let service = session_observer(client, &[], &cfg, MediaLimits::default(), None).unwrap();
    let sink = Browser { changed: false, calls: Mutex::new(Vec::new()) };
    let outcome = service.run_task("inspect", None, 3, &sink).await.unwrap();
    assert_eq!(outcome.desktop_status, DesktopStatus::NeedsInput);
    assert_eq!(outcome.samples[2].role, "review");
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c| c["op"] == "write").count(), 2);
}

#[test]
fn frame_hints_follow_available_fields() {
    assert!(controls::hint("").contains("CLICK_LABEL unavailable"));
    assert!(controls::hint("Button \"OK\" @ 11,12").contains("FILL unavailable"));
    assert!(controls::hint("Edit \"A\" @ 1,2\nEdit \"A\" @ 3,4").contains("FILL and CLICK_LABEL unavailable"));
    assert!(controls::hint("TextArea \"Body\" @ 10,29").is_empty());
}

#[tokio::test(start_paused = true)]
async fn running_app_without_a_window_recovers_once_even_if_frontmost() {
    struct Hidden {
        calls: Mutex<Vec<Value>>,
        mode: &'static str,
    }
    #[async_trait::async_trait]
    impl DesktopActionSink for Hidden {
        async fn exec(&self, request: Value) -> Result<Value, String> {
            let mut calls = self.calls.lock().unwrap();
            calls.push(request.clone());
            assert_eq!(request["app"], "com.example.Demo");
            if request["op"] == "write" {
                assert_eq!(request["action"], "focus");
                assert_eq!(request["frame_pid"], 44);
                assert_eq!(request["frame_revision"], 7);
                assert_eq!(request["restore_window"], true);
                return if self.mode == "paused" { Err("E_USER_PAUSED".into()) } else { Ok(json!({})) };
            }
            assert_eq!(request["op"], "frame");
            assert_eq!(request["report_missing_window"], true);
            if self.mode == "permission" { return Err("E_SCREEN_CAPTURE_PERMISSION".into()); }
            if (calls.len() <= 3 && self.mode != "transient") || calls.len() == 1 || self.mode == "never" {
                return Ok(json!({"pid":44,"frontmost":true,"frame_revision":7,"window_missing":true}));
            }
            Ok(json!({"pid":if self.mode=="changed" {55} else {44},
                "frame_revision":if self.mode=="resume" {8} else {7},
                "window":77, "frontmost":true,"jpeg":"eA=="}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    for mode in ["normal","transient","changed","resume","never","paused","permission"] {
        let sink = Hidden { calls: Mutex::new(Vec::new()), mode };
        let result = perception::acquire(&sink, Some("com.example.Demo"), false, false, None, false, None,
            std::time::Instant::now() + Duration::from_secs(8)).await;
        assert_eq!(result.is_ok(), matches!(mode,"normal"|"transient"), "{mode}");
        let calls = sink.calls.into_inner().unwrap();
        assert_eq!(calls.iter().filter(|r| r["op"]=="write").count(),
            usize::from(!matches!(mode,"transient"|"permission")), "{mode}");
        if mode == "paused" { assert_eq!(calls.len(),4); }
        if mode == "permission" { assert_eq!(calls.len(),1); }
    }
}

#[tokio::test]
async fn literal_native_field_uses_zero_model_calls_and_requires_readback() {
    for verified in [true,false] {
        let client = Arc::new(MockModelClient::new(vec![]));
        let mut cfg = ModelConfig::direct("test","local","");
        cfg.supports_vision = true;
        let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
        let sink = NativeWindow {calls:Mutex::new(Vec::new()),scene:Ok(false),verified};
        let out = service.run_task("在「Subject」填写「周会」",None,3,&sink).await.unwrap();
        assert_eq!(out.desktop_status, if verified {DesktopStatus::Completed} else {DesktopStatus::NeedsInput});
        assert!(client.seen.lock().unwrap().is_empty());
        let calls = sink.calls.lock().unwrap();
        assert_eq!(calls.len(),2);
        assert_eq!(calls[1]["text"],"周会");
    }
}

#[tokio::test]
async fn label_first_discards_ungrounded_batch_and_requests_image() {
    let client = Arc::new(MockModelClient::new(["CLICK 4 5\nTYPE stale","CLICK_LABEL 详情","DONE ok"]
        .into_iter().map(|s|vec![MockStep::Text(s.into())]).collect()));
    let mut cfg = ModelConfig::direct("test","local","");
    cfg.supports_vision = true;
    let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    let sink = Browser { changed:true, calls:Mutex::new(Vec::new()) };
    let out = service.run_task("打开详情",None,3,&sink).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Completed);
    let seen = client.seen.lock().unwrap();
    assert!(seen[0][1].parts.is_empty());
    assert!(!seen[1][1].parts.is_empty());
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c|c["op"]=="write").count(),1);
}

#[tokio::test]
async fn no_review_model_still_vetoes_stalled_click_and_tail() {
    let (status,calls,_) = run("inspect",&["CLICK 200 300","CLICK 201 300","CLICK 202 300\nTYPE stale"],false).await;
    assert_ne!(status,DesktopStatus::Completed);
    assert_eq!(calls.iter().filter(|r|r["action"]=="click_at").count(),2);
    assert!(calls.iter().all(|c|c["action"]!="type"));
}

#[tokio::test]
async fn single_reply_batch_and_conflicting_terminal_status() {
    let (status,calls,n) = run("inspect",&["CLICK 200 300\nTYPE hello\nKEY return","DONE checked"],true).await;
    assert_eq!(status,DesktopStatus::Completed);
    assert_eq!(n,2);
    assert_eq!(calls[4]["key"],"return");
    for reply in ["NOTE calc=115200\nDONE 后续需用户确认","DONE ok\nASK_USER continue","DONE ok\nTYPE stale"] {
        let (status,calls,_) = run("inspect",&[reply],true).await;
        assert_eq!(status,DesktopStatus::NeedsInput);
        assert_eq!(calls.len(),2);
    }
}

#[test]
fn cross_app_visits_follow_observed_frames() {
    let mut visits = completion::Visits::new("先在「计算器」里计算；再打开「文本编辑」写结果；最后切回 Chrome 搜索");
    visits.observe("Calculator");
    assert!(visits.pending().is_some());
    visits.observe("文本编辑");
    assert!(visits.pending().is_some());
    visits.observe("Google Chrome");
    assert!(visits.pending().is_none());
}

#[tokio::test]
async fn premature_done_replans_then_observes_requested_browser() {
    struct Switch(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Switch {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            self.0.lock().unwrap().push(req.clone());
            if req["op"]=="write" {
                assert_eq!(req["action"],"focus");
                if req["app"]=="Chrome" { return Err("E_REOBSERVE".into()); }
                return Ok(json!({}));
            }
            assert_eq!(req["op"],"frame");
            let chrome = req["app"]=="Chrome";
            Ok(json!({"app":if chrome {"Chrome"} else {"企业微信"},"pid":if chrome {2} else {1},
                "frontmost":true,"window":10,"frame_revision":8,"logical_w":900,"logical_h":600,"jpeg":"eA=="}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let sink = Switch(Mutex::new(Vec::new()));
    let client = Arc::new(MockModelClient::new(["NOTE name=example\nDONE ok","FOCUS Chrome\nTYPE stale","DONE checked"]
        .into_iter().map(|s|vec![MockStep::Text(s.into())]).collect()));
    let mut cfg = ModelConfig::direct("test","local","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let out = service.run_task("在企业微信看名字，然后切换到 Chrome",None,3,&sink).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Completed);
    assert_eq!(out.extracted["name"],"example");
    let calls = sink.0.lock().unwrap();
    assert_eq!(calls.iter().filter(|r|r["action"]=="focus").count(),2);
    assert_eq!(calls.last().unwrap()["app"],"Chrome");
}

#[tokio::test(start_paused = true)]
async fn slow_whole_reply_dispatches_three_writes_before_another_inference() {
    let client = Arc::new(MockModelClient::new(vec![
        vec![MockStep::SlowText {delay:Duration::from_secs(5),text:"CLICK 200 300\nTYPE hello\nKEY return".into()}],
        vec![MockStep::SlowText {delay:Duration::from_secs(5),text:"DONE verified".into()}],
    ]));
    let mut cfg = ModelConfig::direct("test","slow-json","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let sink = Browser {changed:true,calls:Mutex::new(Vec::new())};
    let start = tokio::time::Instant::now();
    let out = service.run_task("inspect",None,3,&sink).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Completed);
    assert_eq!(out.samples.len(),2);
    assert_eq!(start.elapsed(),Duration::from_secs(10));
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls[1]["action"],"click_at");
    assert_eq!(calls[2]["action"],"type");
    assert_eq!(calls[3]["key"],"return");
    assert_eq!(calls[4]["op"],"frame");
}

#[tokio::test(start_paused=true)]
async fn local_form_waits_once_and_never_replays_a_partial_write() {
    struct Form {
        mode: &'static str,
        calls: Mutex<Vec<Value>>,
    }
    #[async_trait::async_trait]
    impl DesktopActionSink for Form {
        async fn exec(&self, request:Value) -> Result<Value,String> {
            let mut calls = self.calls.lock().unwrap();
            calls.push(request.clone());
            if request["op"] == "frame" {
                let mut ui = "Edit \"主题\" @ 50,60".to_owned();
                if self.mode != "loading" || calls.len() > 1 {
                    ui.push_str("\nTextField \"正文\" @ 50,110\nEdit \"备注\" @ 50,220");
                }
                if self.mode == "duplicate" { ui.push_str("\nEdit \"备注\" @ 50,300"); }
                return Ok(json!({"app":"demo","frontmost":true,"pid":33,"window":44,
                    "frame_revision":17,"logical_w":1000,"logical_h":1000,
                    "capture":"stream","jpeg":"eA==","ui_summary":ui}));
            }
            assert_eq!(request["action"],"fill_empty");
            assert_eq!(request["frame_pid"],33);
            assert_eq!(request["frame_revision"],17);
            if request["name"]=="正文" {
                match self.mode {
                    "pause" => return Err("E_USER_PAUSED".into()),
                    "moved" => return Err("E_REOBSERVE".into()),
                    "unknown" => return Ok(json!({"verified":false})),
                    _=>{}
                }
            }
            Ok(json!({"verified":true}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let client = Arc::new(MockModelClient::new(vec![]));
    let mut cfg = ModelConfig::direct("test","form","");
    cfg.supports_vision = true;
    let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    for (mode,status,writes) in [
        ("ready",DesktopStatus::Completed,3),("loading",DesktopStatus::Completed,3),
        ("duplicate",DesktopStatus::Blocked,0),("pause",DesktopStatus::Paused,2),
        ("moved",DesktopStatus::Blocked,2),("unknown",DesktopStatus::NeedsInput,2),
    ] {
        let form = Form {mode,calls:Mutex::new(vec![])};
        let start = tokio::time::Instant::now();
        let result = service.run_task("在「主题」填写「周会」，在「正文」填写「明早十点」，在「备注」填写「线上」",None,3,&form).await.unwrap();
        assert_eq!(result.desktop_status,status,"{mode}");
        assert_eq!(result.driver_ms["frame_stream"].len(),if mode=="loading" {2} else {1});
        assert_eq!(start.elapsed(),Duration::from_millis(if mode=="loading"{80}else{0}));
        let calls = form.calls.lock().unwrap();
        let written = calls.iter().filter(|c|c["op"]=="write").collect::<Vec<_>>();
        assert_eq!(written.len(),writes);
        if writes>0 { assert_eq!(written[0]["text"],"周会"); }
        if writes==3 { assert_eq!(written[2]["text"],"线上"); }
    }
    assert!(client.seen.lock().unwrap().is_empty());
}

#[test]
fn literal_form_requires_a_complete_unambiguous_instruction() {
    for bad in ["在「主题」填写「一」然后发送","在「主题」填写「一」，在「主题」填写「二」",
        "在「主题」填写「一」，","在「主题」填写「$foo」","在「主题」填写「一\n二」"] {
        assert!(controls::literal_fields(bad).is_none());
    }
    assert!(matches!(controls::field_plan(&[("主题","s"),("发送","t")],"Edit \"主题\" @ 1,2"),
        Err(controls::Gate::Confirm)));
}

#[tokio::test(start_paused=true)]
async fn document_recovery_requires_explicit_creation_and_observes_before_writing() {
    struct Editor(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Editor {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            let mut calls=self.0.lock().unwrap();
            let restored=calls.iter().any(|r|r["restore_window"]==true);
            calls.push(req.clone());
            if req["restore_window"]==true {
                assert_eq!(req["frame_pid"],54);
                assert_eq!(req["frame_revision"],9);
                return Ok(json!({"new_document_requested":req["new_document"]==true}));
            }
            if req["op"]=="frame" {
                assert!(req["app"].is_string());
                return Ok(if !restored {
                    json!({"window_missing":true,"app":"TextEdit","pid":54,"frame_revision":9,"frontmost":true})
                } else {
                    json!({"app":"TextEdit","pid":54,"frame_revision":9,"window":12,"frontmost":true,
                        "window_title":"未命名","logical_w":800,"logical_h":600,"jpeg":"eA=="})
                });
            }
            if req["action"]=="type" {
                assert!(restored);
                assert_eq!(req[if cfg!(windows) { "window" } else { "frame_window" }],12);
            }
            Ok(json!({}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    for (goal,create) in [("打开文本编辑，新建一个文档，输入一份周报",true),
                         ("打开文本编辑，查看已有文档，不要新建文档",false)] {
        let replies=if create {vec!["DONE old document","TYPE 周报","DONE checked"]} else {vec!["DONE checked"]};
        let client=Arc::new(MockModelClient::new(replies.into_iter()
            .map(|s|vec![MockStep::Text(s.into())]).collect()));
        let mut cfg=ModelConfig::direct("test","local","");
        cfg.supports_vision=true;
        let service=observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
        let sink=Editor(Mutex::default());
        let out=service.run_task(goal,Some("TextEdit"),3,&sink).await.unwrap();
        assert_eq!(out.desktop_status,DesktopStatus::Completed);
        let calls=sink.0.lock().unwrap();
        assert_eq!(calls.iter().filter(|r|r["new_document"]==true).count(),usize::from(create));
        assert_eq!(calls.iter().filter(|r|r["action"]=="type").count(),usize::from(create));
    }
}

#[test]
fn numbered_goal_and_tab_observations_do_not_accept_unvisited_pages() {
    let goal="完成以下连续任务：\n\n1. 打开系统计算器，计算。\n2. 打开文本编辑，新建文档。\n3. 切换到 Chrome。";
    assert_eq!(routing::target(goal),routing::target("计算器"));
    let mut visits=completion::Visits::new(goal);
    visits.observe("Calculator");
    assert_eq!(visits.pending(),routing::target("文本编辑"));
    visits.observe("文本编辑");
    assert_eq!(visits.pending(),routing::target("chrome"));
    let mut check=completion::Requirements::new("在 Chrome 分别新建三个标签页，打开三个网站。");
    let mut frame=FrameGeometry{app:"Google Chrome".into(),frontmost:true,..Default::default()};
    for page in ["A","B","A"] {
        check.ack(&StreamAction::Navigate("https://example.org".into()),&frame);
        frame.window_title=page.into();
        check.observe(&frame);
    }
    assert!(check.missing().is_some());
    check.ack(&StreamAction::Focus("Chrome".into()),&frame);
    frame.window_title="C".into();
    check.observe(&frame);
    assert!(check.missing().is_some());
    check.ack(&StreamAction::Navigate("https://example.org".into()),&frame);
    frame.window_title="Third".into();
    check.observe(&frame);
    assert!(check.missing().is_none());
}

#[tokio::test]
async fn destination_cannot_replace_the_source_address_or_issue_following_keys() {
    for (value,expected) in [("$email",DesktopStatus::Completed),("mailto:a@example.org",DesktopStatus::Completed),
                            ("other@example.org",DesktopStatus::NeedsInput)] {
        let tail=if expected==DesktopStatus::Completed {"DONE checked"} else {"TYPE stale"};
        let reply=format!("NOTE email={value}\n{tail}");
        let (status,calls,_)=run("inspect",&["NOTE email=a@example.org\nWAIT 100",&reply],true).await;
        assert_eq!(status,expected);
        assert!(!calls.iter().any(|c|c["action"]=="type"));
    }
}

#[test]
fn document_title_is_not_a_report_and_bundle_ids_match_display_names() {
    assert!(completion::same_app("com.tencent.WeWorkMac", "企业微信") || cfg!(windows));
    let editor = FrameGeometry { app:"TextEdit".into(),frontmost:true,..Default::default() };
    let mut goal=completion::Requirements::new("打开文本编辑，新建一个文档，输入周报，每部分三条，标题加粗");
    goal.ack(&StreamAction::Type("项目周报".into()),&editor);
    assert!(goal.missing().unwrap().contains("正文"));
    goal.ack(&StreamAction::Type("\n正文1\n正文2".into()),&editor);
    goal.editor_frame(&editor,&json!({"document_structure":{"nonempty_lines":1}}));
    assert!(goal.missing().unwrap().contains("正文"));
    goal.editor_frame(&editor,&json!({"document_structure":{"nonempty_lines":3}}));
    assert!(goal.missing().unwrap().contains("加粗"));
    goal.ack(&StreamAction::Key("cmd+b".into()),&editor);
    assert!(goal.missing().is_none());
}

#[tokio::test(start_paused=true)]
async fn animated_page_only_allows_non_spatial_navigation_after_repeated_changes() {
    struct Animated(&'static str);
    #[async_trait::async_trait]
    impl DesktopActionSink for Animated {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            assert_eq!(req["probe"],true);
            Ok(json!({"scene_changed":true,"window_title":self.0}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let geom=FrameGeometry {app:"Chrome".into(),window_title:"store".into(),
        frontmost:true,window:Some(34),pid:Some(8),revision:Some(9),..Default::default()};
    for title in ["store","another"] {
        let mut watch=scheduler::Watch::new(&json!({"supports_probe":true}),&geom);
        watch.dynamic(&geom.window_title);
        let result=watch.until(&Animated(title),tokio::time::sleep(Duration::from_secs(1))).await.unwrap();
        assert_eq!(result.is_some(),title=="store");
        if result.is_some() {
            for line in ["TYPE stale","KEY return","CLICK 2 3","NOTE email=a@example.org","DONE ok"] {
                assert!(!watch.allows(&parse_stream_action(line).unwrap()));
            }
            assert!(watch.allows(&StreamAction::Key("cmd+t".into())));
        }
    }
}

#[tokio::test]
async fn uncertain_typing_stops_before_return_and_never_replays() {
    struct Editor(bool, Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Editor {
        async fn exec(&self, req: Value) -> Result<Value, String> {
            if req["op"] == "frame" {
                return Ok(json!({"app":"demo","frontmost":true,"pid":33,"window":44,
                    "frame_revision":17,"logical_w":1000,"logical_h":1000,"jpeg":"eA=="}));
            }
            self.1.lock().unwrap().push(req);
            if self.0 { Err("type_unverified".into()) } else { Ok(json!({"verified":false})) }
        }
        fn progress(&self, _:String, _:u32, _:u32) {}
    }
    for legacy in [true, false] {
        let client = Arc::new(MockModelClient::new(vec![
            vec![MockStep::Text("TYPE hello\nKEY return\n".into())],
            vec![MockStep::Text("TYPE hello\n".into())],
        ]));
        let mut cfg = ModelConfig::direct("test","planner","");
        cfg.supports_vision = true;
        let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
        let sink = Editor(legacy, Mutex::new(vec![]));
        let result = service.run_task("write a note",None,3,&sink).await.unwrap();
        assert_eq!(result.desktop_status, DesktopStatus::NeedsInput);
        assert!(result.first_action_ack_ms.is_none());
        let calls = sink.1.into_inner().unwrap();
        assert_eq!(calls.len(),1);
        assert_eq!(calls[0]["action"],"type");
    }
}

#[test]
fn one_input_cannot_establish_three_new_draft_fields() {
    let mut req = completion::Requirements::new("打开 Gmail，新建一封邮件草稿，填写收件人、主题和正文。");
    let gmail = FrameGeometry {app:"Chrome".into(), window_title:"Inbox - Gmail".into(), ..Default::default()};
    for value in ["a@example.com","a@example.com","Subject"] {
        req.ack(&StreamAction::Type(value.into()),&gmail);
        assert!(req.insufficient_draft());
    }
    req.ack(&StreamAction::Type("Body".into()),&gmail);
    assert!(!req.insufficient_draft());
    assert!(!completion::Requirements::new("打开 Gmail，查看已有草稿的收件人、主题和正文").insufficient_draft());
}

#[tokio::test]
async fn new_document_ack_cannot_authorize_typing_in_original_window() {
    struct Original(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Original {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            if req["op"] == "frame" {
                return Ok(json!({"app":"TextEdit","frontmost":true,"pid":33,"window":44,
                    "document_structure":{"characters":23},"frame_revision":17,
                    "logical_w":1000,"logical_h":1000,"jpeg":"eA=="}));
            }
            self.0.lock().unwrap().push(req);
            Ok(json!({}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let sink = Original(Mutex::new(vec![]));
    let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("TYPE bad".into())]]));
    let mut cfg = ModelConfig::direct("test","planner","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let result = service.run_task("打开文本编辑，新建一个文档，输入周报",None,3,&sink).await.unwrap();
    assert_eq!(result.desktop_status, DesktopStatus::NeedsInput);
    let calls = sink.0.into_inner().unwrap();
    assert_eq!(calls.len(),2);
    assert_eq!(calls[0]["action"],"focus");
    assert_eq!(calls[1]["key"],if cfg!(windows) { "ctrl+n" } else { "cmd+n" });
}

#[tokio::test]
async fn protected_write_requires_positive_driver_verification() {
    let client = Arc::new(MockModelClient::new(vec![]));
    let mut cfg = ModelConfig::direct("test","planner","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let sink = Browser { changed:false, calls:Mutex::new(vec![]) };
    let frame = FrameGeometry {app:"Chrome".into(),frontmost:true,..Default::default()};
    let action = StreamAction::Type("draft".into());
    let result = service.dispatch_checked(&action, &mut None, &frame, &sink, true).await;
    assert_eq!(result.unwrap_err(), "E_WRITE_UNCERTAIN");
    let calls = sink.calls.into_inner().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["require_empty"], true);
}

#[tokio::test(start_paused=true)]
async fn native_event_cancels_stale_command_before_first_probe() {
    struct ChangingWindow {
        events: watch::Sender<u64>,
        frames: Mutex<u64>,
    }
    #[async_trait::async_trait]
    impl DesktopActionSink for ChangingWindow {
        fn scene_events(&self) -> Option<watch::Receiver<u64>> {
            Some(self.events.subscribe())
        }
        async fn exec(&self, request:Value) -> Result<Value,String> {
            assert_eq!(request["op"],"frame","stale write reached native driver");
            assert_ne!(request["probe"],true);
            let mut n = self.frames.lock().unwrap();
            *n += 1;
            if *n == 1 {
                let tx = self.events.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    tx.send_replace(1);
                });
            }
            Ok(json!({"app":"demo","frontmost":true,"pid":33,"window":44,
                "frame_revision":17,"logical_w":1000,"logical_h":1000,
                "jpeg":"eA==","supports_probe":true,"observation":*n,"changed":true}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let sink = ChangingWindow {events:watch::channel(0).0,frames:Mutex::new(0)};
    let client = Arc::new(MockModelClient::new(vec![
        vec![MockStep::SlowText{delay:Duration::from_millis(200),text:"TYPE stale\n".into()}],
        vec![MockStep::Text("DONE checked".into())],
    ]));
    let mut cfg = ModelConfig::direct("test","events","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let start = tokio::time::Instant::now();
    let result = service.run_task("inspect",None,3,&sink).await.unwrap();
    assert_eq!(result.desktop_status,DesktopStatus::Completed);
    assert_eq!(*sink.frames.lock().unwrap(),2);
    assert!(start.elapsed()<Duration::from_millis(100));
}

#[tokio::test(start_paused=true)]
async fn locator_is_advisory_bounded_and_filters_sensitive_hits() {
    for (reply,expected) in [
        (MockStep::Text("POINT 310 440".into()),true),
        (MockStep::Text("POINT 512 604".into()),false),
        (MockStep::SlowText{delay:Duration::from_secs(2),text:"POINT 310 440".into()},false),
    ] {
        let client = Arc::new(MockModelClient::new(vec![
            vec![MockStep::Text("CLICK_LABEL Gallery\n".into())],
            vec![reply],
            vec![MockStep::Text("BLOCKED inspect".into())],
        ]));
        let mut cfg = ModelConfig::direct("test","default","");
        cfg.supports_vision = true;
        let mut ground = cfg.clone();
        ground.profile = "desktop-ground".into();
        ground.model_id = "pointer".into();
        let service = session_observer(client.clone(), &[ground], &cfg, MediaLimits::default(), None).unwrap();
        let browser = Browser {calls:Mutex::new(Vec::new()),changed:true};
        let start = tokio::time::Instant::now();
        service.run_task("inspect Gallery",None,4,&browser).await.unwrap();
        assert!(start.elapsed() < Duration::from_millis(500));
        assert!(browser.calls.lock().unwrap().iter().all(|r| r["op"] != "write"));
        let seen = client.seen.lock().unwrap();
        assert_eq!(seen.len(),3);
        assert_eq!(seen[2][1].content.contains("Unverified locator hint"),expected);
    }
}

#[cfg(target_os="macos")]
#[tokio::test]
async fn append_requires_bound_document_and_positive_receipt() {
    let mut cfg = ModelConfig::direct("test","planner","");
    cfg.supports_vision = true;
    let service = observer(Arc::new(MockModelClient::new(vec![])),None,&cfg,MediaLimits::default(),None).unwrap();
    let sink = Browser { changed:false, calls:Mutex::new(vec![]) };
    let frame = FrameGeometry {app:"Notes".into(),frontmost:true,pid:Some(33),window:Some(44),revision:Some(17),..Default::default()};
    let action = StreamAction::Append("🙂".into());
    let bounded = evidence::MeasuredSink::new(&sink,2);
    assert!(service.dispatch_checked(&action,&mut None,&frame,&bounded,true).await.is_err());
    let error = service.dispatch_checked(&action,&mut None,&frame,&bounded,false).await.unwrap_err();
    assert_eq!(error,"E_WRITE_UNCERTAIN");
    let calls = sink.calls.lock().unwrap();
    assert_eq!(calls.len(),1);
    assert_eq!(calls[0]["append"],true);
    assert!(calls[0]["timeout_ms"].as_u64().unwrap() <= 2000);
}

#[tokio::test]
async fn approval_timeout_never_relaunches_or_replays() {
    struct Pending(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Pending {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            self.0.lock().unwrap().push(req.clone());
            if req["op"]=="frame" {
                return Ok(json!({"app":"example","jpeg":"eA==","pid":1,"window":2,"frontmost":true,
                    "frame_revision":1,"logical_w":800,"logical_h":600}));
            }
            Err("E_APPROVAL_TIMEOUT".into())
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let sink = Pending(Mutex::new(vec![]));
    let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("FOCUS ExampleApp\nTYPE wrong\n".into())]]));
    let mut cfg = ModelConfig::direct("test","planner","");
    cfg.supports_vision = true;
    let service = observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    let result = service.run_task("inspect the requested app",None,3,&sink).await.unwrap();
    assert_eq!(result.desktop_status,DesktopStatus::NeedsInput);
    let calls = sink.0.lock().unwrap();
    assert_eq!(calls.len(),2);
    assert_eq!(calls[1]["action"],"focus");
}

// Exercise the production planner and HTTP encoder with generated pixels only.
// Keep this in the crate so session_observer stays private.
mod desktop_image_wire {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn jpeg(color: u8, width: u32) -> String {
        let image = image::RgbImage::from_pixel(width, 24, image::Rgb([color; 3]));
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&image).unwrap();
        STANDARD.encode(bytes)
    }

    struct Frames {
        case: &'static str,
        round: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl DesktopActionSink for Frames {
        async fn exec(&self, request: Value) -> Result<Value, String> {
            assert_eq!(request["op"], "frame");
            let first = self.round.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0;
            let mut frame = json!({
                "app":"fixture", "pid":33, "window":if !first && self.case=="switch" {45} else {44},
                "frontmost":true, "frame_revision":17, "logical_w":800, "logical_h":600,
                "observation":if first {1} else {2}, "changed":!first,
                "jpeg":jpeg(if first {40} else {190}, 96)
            });
            if !first && matches!(self.case, "crop" | "single" | "budget") {
                frame["detail"] = json!({"box":[50,90,200,450],"jpeg":jpeg(99,32)});
            }
            // Allow the asynchronous historical thumbnail to complete.
            if !first { tokio::time::sleep(Duration::from_millis(60)).await; }
            Ok(frame)
        }
        fn progress(&self, _:String, _:u32, _:u32) {}
    }

    async fn serve(listener: TcpListener, stream: bool) -> Vec<Vec<String>> {
        let mut requests = Vec::new();
        for command in ["WAIT 80\n", "BLOCKED inspection finished\n"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            let body = loop {
                assert!(socket.read_buf(&mut bytes).await.unwrap() > 0);
                let Some(pos) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else { continue };
                let headers = String::from_utf8_lossy(&bytes[..pos]).to_ascii_lowercase();
                let length: usize = headers.lines().find_map(|line|line.strip_prefix("content-length: "))
                    .unwrap().parse().unwrap();
                if bytes.len() >= pos+4+length {
                    break serde_json::from_slice::<Value>(&bytes[pos+4..]).unwrap();
                }
            };
            assert_eq!(body["stream"], stream);
            let content = body["messages"].as_array().unwrap().last().unwrap()["content"].as_array().unwrap();
            requests.push(content.iter().filter_map(|part|part["image_url"]["url"].as_str())
                .map(|url|url.strip_prefix("data:image/jpeg;base64,").unwrap().to_string()).collect());
            let (mime, payload) = if stream {
                let delta = json!({"choices":[{"delta":{"content":command}}]});
                ("text/event-stream", format!("data: {delta}\n\ndata: [DONE]\n\n"))
            } else {
                ("application/json", json!({"choices":[{"message":{"role":"assistant","content":command},
                    "finish_reason":"stop"}]}).to_string())
            };
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",payload.len()).as_bytes()).await.unwrap();
        }
        requests
    }

    #[tokio::test]
    async fn desktop_image_wire_preserves_image_order_limits_and_scope() {
        for stream in [false, true] {
            for case in ["crop","single","budget","history","switch"] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut cfg = ModelConfig::direct("openai_compatible","fixture",format!("http://{}/v1",listener.local_addr().unwrap()));
                cfg.api_key_required = false;
                cfg.supports_vision = true;
                cfg.max_images_per_request = if case == "single" {1} else {2};
                cfg.adapter.desktop_stream = Some(stream);
                let mut limits = MediaLimits::default();
                if case == "budget" { limits.max_total_image_bytes = 1000; }
                let client = Arc::new(laji_model::HttpModelClient::new());
                let service = session_observer(client, &[], &cfg, limits, None).unwrap();
                let sink = Frames {case, round:0.into()};
                let run = service.run_task("inspect the fixture", None, 3, &sink);
                let (out, sent) = tokio::time::timeout(Duration::from_secs(5),async {
                    tokio::join!(run, serve(listener,stream))
                }).await.unwrap();
                assert_eq!(out.unwrap().desktop_status, DesktopStatus::Blocked);
                assert_eq!(sent[0], [jpeg(40,96)]);
                assert_eq!(sent[1].last(),Some(&jpeg(190,96)));
                assert_eq!(sent[1].len(),if matches!(case,"crop"|"history") {2} else {1},"{case}");
                if case == "crop" { assert_eq!(sent[1][0], jpeg(99,32)); }
                if case == "history" {
                    let thumb = image::load_from_memory(&STANDARD.decode(&sent[1][0]).unwrap()).unwrap();
                    assert!(thumb.to_rgb8().get_pixel(0,0)[0] < 60);
                }
                eprintln!("desktop wire stream={stream} case={case} images=1 -> {}",sent[1].len());
            }
        }
    }
}

#[test]
fn explicit_return_requires_a_new_foreground_visit() {
    let mut visits = completion::Visits::new("在 Chrome 查资料，然后打开计算器，最后返回 Chrome 核对");
    visits.observe("Calculator");
    assert_eq!(visits.pending(),routing::target("chrome"));
    visits.observe("Google Chrome");
    assert_eq!(visits.pending(),routing::target("计算器"));
    visits.observe("计算器");
    assert_eq!(visits.pending(),routing::target("chrome"));
    visits.observe("Chrome");
    assert_eq!(visits.pending(),None);
}

#[test]
fn local_fill_never_discards_other_instructions() {
    let parse = |goal| controls::literal_fields_for_window(goal,"Google Chrome");
    assert!(parse("在 Chrome，在「主题」填写「进度」").is_some());
    for goal in ["在 Safari，在「主题」填写「进度」","在 Chrome 不要操作，在「主题」填写「进度」",
                 "在 Chrome，在「主题」填写「进度」，然后发送"] {
        assert!(parse(goal).is_none());
    }
}

#[tokio::test(start_paused=true)]
async fn wait_for_label_wakes_before_fallback_timer() {
    struct Labels(watch::Receiver<u64>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Labels {
        fn scene_events(&self)->Option<watch::Receiver<u64>> { Some(self.0.clone()) }
        async fn exec(&self,req:Value)->Result<Value,String> {
            assert_eq!(req["op"],"frame");
            Ok(json!({"pid":7,"window":11,"frontmost":true,"frame_revision":1,
                "ui_summary":"Button \"Ready\" @ 40,20"}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let (tx,rx)=watch::channel(6);
    let start=tokio::time::Instant::now();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(12)).await;
        tx.send_replace(7);
    });
    let next=perception::until_label(&Labels(rx),json!({"pid":7,"window":11,"frontmost":true,
        "frame_revision":1,"observation":7}),"Ready",std::time::Instant::now()+Duration::from_secs(2)).await.unwrap();
    assert!(controls::has_unique(&next,"Ready"));
    assert!(start.elapsed()<Duration::from_millis(80));
}

#[tokio::test]
async fn action_timing_excludes_focus_and_separates_rounds() {
    let browser=Browser{changed:true,calls:Mutex::new(Vec::new())};
    let meter=evidence::MeasuredSink::new(&browser,10);
    meter.exec(json!({"op":"write","action":"focus"})).await.unwrap();
    assert!(meter.first_ack().is_none());
    for r in [1,1,2] {
        meter.begin_round(r);
        meter.exec(json!({"op":"write","action":"key"})).await.unwrap();
    }
    let times=meter.timings();
    assert!(times["first_dispatch"][0] <= meter.first_ack().unwrap());
    assert_eq!(times["action_ack"].len(),3);
    assert_eq!(times["gap_same_round"].len(),1);
    assert_eq!(times["gap_next_round"].len(),1);
}

#[tokio::test]
async fn nonstream_multistep_starts_with_visual_context() {
    let client = Arc::new(MockModelClient::new(["CLICK_LABEL 详情","DONE ok"]
        .into_iter().map(|s|vec![MockStep::Text(s.into())]).collect()));
    let mut cfg = ModelConfig::direct("test","local","");
    cfg.supports_vision = true;
    cfg.adapter.desktop_stream = Some(false);
    let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    let sink = Browser { changed:true, calls:Mutex::new(Vec::new()) };
    let out = service.run_task("打开详情，然后核对页面",None,3,&sink).await.unwrap();
    assert_eq!(out.desktop_status,DesktopStatus::Completed);
    let seen = client.seen.lock().unwrap();
    assert_eq!(seen.len(),2);
    assert!(!seen[0][1].parts.is_empty());
    assert_eq!(out.driver_ms["plan_start"].len(),2);
    assert!(out.driver_ms["plan_start"][0] <= out.driver_ms["first_dispatch"][0]);
}

#[tokio::test]
async fn once_blocks_coordinate_replay_even_after_a_changed_frame() {
    let (_,calls,_) = run("点一次详情，检查状态",&["CLICK_LABEL 详情","CLICK 234 300","DONE ok"],true).await;
    assert_eq!(calls.iter().filter(|r| r["action"]=="click_at").count(),1);
}

#[test]
fn once_is_scoped_and_counter_requires_a_fresh_increment() {
    let mut ledger = controls::ClickLimits::default();
    let goal="先点一次检查，再点下一项直到第 8 项，点一次结束";
    let ui="Button \"检查\" @ 111,111\nButton \"下一项\" @ 300,111\nStaticText \"进度 第 6 项\" @ 100,700";
    let mut g=FrameGeometry{pid:Some(7),window:Some(8),revision:Some(1),frontmost:true,..Default::default()};
    ledger.observe(goal,ui);
    let click=|x| StreamAction::Click{x,y:111.,kind:"click_at"};
    ledger.ack(goal,&g,ui,&click(111.));
    let mut pronoun = controls::ClickLimits::default();
    let request = "找到检查按钮，只点它一次，不能点跳过";
    pronoun.ack(request,&g,ui,&click(111.));
    assert!(pronoun.blocked(request,&g,ui,&click(111.),false));
    assert!(ledger.blocked(goal,&g,&ui.replace("111,111","800,111"),&click(800.),false));
    assert!(!ledger.blocked(goal,&g,ui,&click(300.),false));
    ledger.ack(goal,&g,ui,&click(300.));
    assert!(ledger.advance(&g,ui).is_none());
    ledger.ack(goal,&g,ui,&click(300.));
    assert!(ledger.advance(&g,&ui.replace("6 项","7 项")).is_some());
    let mut pronoun = controls::ClickLimits::default();
    let request = "找到检查按钮，只点它一次，不能点跳过";
    pronoun.ack(request,&g,ui,&click(111.));
    assert!(pronoun.blocked(request,&g,ui,&click(111.),false));
    assert!(ledger.blocked(goal,&g,&ui.replace("6 项","8 项"),&click(300.),false));
    ledger.ack(goal,&g,ui,&click(300.));
    g.window=Some(9);
    assert!(ledger.advance(&g,&ui.replace("6 项","7 项")).is_none());
    assert!(!ledger.blocked(goal,&g,ui,&click(111.),false));
}

#[tokio::test]
async fn bounded_navigation_reuses_only_verified_increments() {
    #[derive(Default)]
    struct Steps(Mutex<Vec<Value>>,bool);
    #[async_trait::async_trait]
    impl DesktopActionSink for Steps {
        async fn exec(&self, req: Value) -> Result<Value,String> {
            let mut clicks=self.0.lock().unwrap();
            if req["action"]=="click_at" {
                clicks.push(req);
                return Ok(json!({}));
            }
            let n=if self.1 {0} else {clicks.len()};
            if !self.1 && (2..8).contains(&n) {
                assert_eq!(req["timeout_ms"],80);
                assert!(req.get("regional").is_none());
            }
            if n==8 { assert_eq!(req["timeout_ms"],150); }
            Ok(json!({"app":"chrome","frontmost":true,"pid":33,"window":44,"frame_revision":17,
                "supports_button_guard":true,"channel":"ax","waited_ms":12,"logical_w":1000,"logical_h":1000,
                "jpeg":"eA==","changed":true,
                "ui_summary":format!("Button \"下一项\" @ 200,500\nStaticText \"第 {n} 项\" @ 200,700")}))
        }
        fn progress(&self,_:String,_:u32,_:u32){}
    }
    let client=Arc::new(MockModelClient::new(vec![vec![MockStep::Text("CLICK_LABEL 下一项\nWAIT 300".into())],
        vec![MockStep::Text("DONE ok".into())]]));
    let mut cfg=ModelConfig::direct("test","local","");
    cfg.supports_vision=true;
    let service=observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    let sink=Steps::default();
    let result=service.run_task("点下一项直到第 8 项，检查界面",None,12,&sink).await.unwrap();
    assert_eq!(result.desktop_status,DesktopStatus::Completed);
    assert_eq!(client.seen.lock().unwrap().len(),2);
    let calls=sink.0.lock().unwrap();
    assert_eq!(calls.len(),8);
    assert_eq!(result.driver_ms["local_advance"].len(),7);
    assert_eq!(result.driver_ms["wait_command_ms"],[300]);
    assert_eq!(result.driver_ms["wait_budget_ms"],[300,80,80,80,80,80,80,150]);
    assert_eq!(result.driver_ms["waited_ms"],[12;8]);
    assert!(calls[1..].iter().all(|a|a["expected_button"]=="下一项" && a["frame_pid"]==33));
    drop(calls);
    let local=Steps::default();
    let direct=service.run_task("在 Chrome，点下一项直到第 8 项",None,12,&local).await.unwrap();
    assert_eq!(direct.desktop_status,DesktopStatus::Completed);
    assert!(direct.samples.is_empty());
    assert_eq!(direct.driver_ms["local_advance"].len(),8);
    assert_eq!(direct.driver_ms["local_navigation_verified"].len(),1);
    assert_eq!(client.seen.lock().unwrap().len(),2);
    let frozen=Steps(Mutex::default(),true);
    let client=Arc::new(MockModelClient::new(vec![vec![MockStep::Text("CLICK_LABEL 下一项\nWAIT 300".into())]]));
    let service=observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
    let result=service.run_task("点下一项直到第 8 项",None,12,&frozen).await.unwrap();
    assert_eq!(result.desktop_status,DesktopStatus::NeedsInput);
    assert_eq!(result.driver_ms["counter_unconfirmed"].len(),1);
    assert_eq!(frozen.0.lock().unwrap().len(),1);
}

#[test]
fn return_to_final_app_prevents_replaying_source() {
    let mut visits = completion::Visits::new("在 TextEdit 读取邮箱，切到 Chrome 填写，切回 TextEdit 再核对，最后返回 Chrome 检查");
    assert!(visits.reads_editor("在 TextEdit 读取邮箱，切到 Chrome 填写"));
    let editor = if cfg!(windows) { "notepad" } else { "com.apple.TextEdit" };
    for name in ["文本编辑","Google Chrome",editor] {
        visits.observe(name);
        assert!(!visits.replay("Google Chrome",editor));
    }
    visits.observe("Chrome");
    assert!(visits.replay("Google Chrome",editor));
    assert!(!visits.replay("Google Chrome","Chrome"));
}

#[tokio::test]
async fn source_binding_follows_destination_and_rejects_stale_write() {
    struct Bound;
    #[async_trait::async_trait]
    impl DesktopActionSink for Bound {
        async fn exec(&self,r:Value)->Result<Value,String> {
            if r["op"]=="frame" {
                assert_eq!(r["bind_read_source"],true);
                return Ok(json!({"source_binding":"v1"}));
            }
            assert_eq!(r["source_binding"],"v1");
            Err("E_SOURCE_CHANGED".into())
        }
        fn progress(&self,_:String,_:u32,_:u32){}
    }
    let mut sink=evidence::MeasuredSink::new(&Bound,5);
    sink.bind_source=true;
    sink.exec(json!({"op":"frame"})).await.unwrap();
    let e=sink.exec(json!({"op":"write","action":"type"})).await.unwrap_err();
    assert!(is_fatal_interrupt(&e));
    assert_eq!(sink.first_ack(),None);
    assert_eq!(sink.timings()["source_invalidated"].len(),1);
}

#[test]
fn literal_navigation_rejects_extra_instructions_and_ambiguous_counts() {
    let geom = FrameGeometry { frontmost:true, app:"Google Chrome".into(),pid:Some(5),
        window:Some(6),revision:Some(7),logical_w:800.,logical_h:600.,..Default::default() };
    let ui = "Button \"下一页\" @ 400,500\nStaticText \"第 1 页\" @ 100,200";
    let mut clicks = controls::ClickLimits::default();
    let goal = "在 Chrome，点击下一页直到第 5 页。";
    clicks.observe(goal,ui);
    assert!(clicks.literal_start(goal,&geom,ui,5).is_some());
    assert!(clicks.pending_count(ui).unwrap().contains("CLICK_LABEL 下一页"));
    for other in [ui.replace("第 1 页","第 6 页"),format!("{ui}\nButton \"下一页\" @ 600,500")] {
        assert!(!clicks.pending_count(&other).unwrap().contains("CLICK_LABEL"));
    }
    assert!(clicks.literal_start(goal,&geom,&ui.replace("第 1 页","未知"),6).is_none());
    assert!(clicks.literal_start(goal,&geom,ui,4).is_none());
    for invalid in ["不要点击下一页直到第 5 页","在 Safari，点击下一页直到第 5 页",
        "点击下一页直到第 5 页，再点确认","如果已登录，点击下一页直到第 5 页"] {
        assert!(clicks.literal_start(invalid,&geom,ui,6).is_none());
    }
    for extra in ["StaticText \"第 3 页\" @ 80,80","Button \"下一页\" @ 600,500",
        "Button \"提交\" @ 401,501"] {
        assert!(clicks.literal_start(goal,&geom,&format!("{ui}\n{extra}"),6).is_none());
    }
}

#[tokio::test]
async fn newly_qualified_auto_is_used_only_at_round_boundary_then_demoted_on_missing_evidence() {
    struct Calibrating { browser:Browser, candidate:ModelConfig }
    #[async_trait::async_trait]
    impl DesktopActionSink for Calibrating {
        async fn exec(&self,req:Value)->Result<Value,String> {
            if req["action"]=="click_at" {
                evidence::calibrated(&self.candidate,vec![310,320,330]);
            }
            self.browser.exec(req).await
        }
        fn progress(&self,_:String,_:u32,_:u32){}
    }
    let mut cfg=ModelConfig::direct("test","primary","https://live-promotion.invalid");
    cfg.profile="auto-primary".into();
    cfg.supports_vision=true;
    let mut candidate=cfg.clone();
    candidate.profile="auto-low-latency".into();
    candidate.model_id="candidate".into();
    let client=Arc::new(MockModelClient::new(["CLICK 210 350","CLICK 720 400","DONE ok"]
        .into_iter().map(|s|vec![MockStep::Text(s.into())]).collect()));
    let mut service=observer(client,None,&cfg,MediaLimits::default(),None).unwrap();
    Arc::get_mut(&mut service).unwrap().candidates.push(candidate.clone());
    let sink=Calibrating{browser:Browser{changed:true,calls:Mutex::new(vec![])},candidate};
    let run=service.run_task("inspect",None,4,&sink).await.unwrap();
    assert_eq!(run.desktop_status, DesktopStatus::Completed);
    assert_eq!(run.samples.iter().map(|s|s.model.as_str()).collect::<Vec<_>>(),["primary","candidate","primary"]);
    assert_eq!(run.driver_ms["planner_promoted"].len(),1);
    assert_eq!(run.driver_ms["planner_restored"].len(),1);
    let mut single=sink.candidate.clone();
    single.adapter.desktop_stream=Some(false);
    evidence::calibrated(&single,vec![120,130,125]);
    assert!(evidence::eligible(&single));
    assert!(!evidence::eligible(&sink.candidate));
}

#[tokio::test]
async fn hidden_counter_needs_one_guarded_click_then_observed_first_item() {
    struct List {
        mode: &'static str,
        writes: Mutex<usize>,
    }
    #[async_trait::async_trait]
    impl DesktopActionSink for List {
        async fn exec(&self,req:Value) -> Result<Value,String> {
            if req["action"]=="focus" {
                if self.mode=="collision" {return Err("E_AMBIGUOUS_WINDOW".into());}
                return Ok(json!({}));
            }
            let mut n=self.writes.lock().unwrap();
            if req["op"]=="write" {
                assert_eq!(req["action"],"click_at");
                assert_eq!(req["expected_button"],"下一项");
                assert_eq!(req["frame_pid"],33);
                if self.mode=="overlay" { return Err("E_REOBSERVE CU_POINT_OVERLAY secret".into()); }
                *n+=1;
                return Ok(json!({}));
            }
            let status = match self.mode {
                "skip" if *n>0 => "第 2 项".to_string(),
                "freeze" if *n>0 => "第 0 项".to_string(),
                "no-count" => "尚未核对".to_string(),
                "conflict" => "第 0 项 · 第 2 项".to_string(),
                "alternative" => "3/8".to_string(),
                "numeric" => "3".to_string(),
                "already" => "第 8 项".to_string(),
                _ if *n==0 => "尚未核对".to_string(),
                _ => format!("尚未核对 · 第 {} 项", *n),
            };
            let mut ui = format!("Button \"下一项\" @ 200,687\nStaticText \"{status}\" @ 200,800");
            if self.mode=="duplicate" {ui.push_str("\nButton \"下一项\" @ 500,300");}
            let window=if self.mode=="switch" && *n>0 {45} else {44};
            Ok(json!({"app":"Google Chrome","pid":33,"window":window,"frame_revision":7,
                "supports_button_guard":true,"channel":"ax","frontmost":true,"ui_summary":ui,
                "logical_w":900,"logical_h":760,"jpeg":"eA==","changed":true}))
        }
        fn progress(&self,_:String,_:u32,_:u32){}
    }
    let mut cfg=ModelConfig::direct("test","local","");
    cfg.supports_vision=true;
    for (mode,writes) in [("reveal",8),("freeze",1),("skip",1),("no-count",1),("switch",1),
                         ("duplicate",0),("conflict",0),("alternative",0),("numeric",0),("already",0),("collision",0),("overlay",0)] {
        let client=Arc::new(MockModelClient::new(vec![]));
        let service=observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
        let list=List{mode,writes:Mutex::new(0)};
        let out=service.run_task("在 Chrome，点下一项直到第 8 项。",Some("Google Chrome"),12,&list).await.unwrap();
        assert_eq!(*list.writes.lock().unwrap(),writes,"{mode}");
        if mode=="overlay" {
            assert_eq!(out.desktop_status,DesktopStatus::Blocked);
            assert_eq!(out.driver_ms["navigation_overlay_unverified"].len(),1);
            assert_eq!(out.driver_ms["driver_error"].len(),1);
            assert!(client.seen.lock().unwrap().is_empty());
            continue;
        }
        assert_eq!(out.desktop_status,if writes==8 || mode=="already" {DesktopStatus::Completed} else {DesktopStatus::NeedsInput},"{mode}");
        assert!(client.seen.lock().unwrap().is_empty(),"{mode}");
        if writes==8 {
            assert_eq!(out.driver_ms["first_position_verified"].len(),1);
            assert_eq!(out.driver_ms["local_advance"].len(),8);
        }
    }
}

#[tokio::test]
async fn compound_counter_enforces_each_prerequisite_and_verifies_the_final_frame() {
    #[derive(Default)]
    struct Review(Mutex<Vec<Value>>, &'static str);
    #[async_trait::async_trait]
    impl DesktopActionSink for Review {
        async fn exec(&self, req: Value) -> Result<Value, String> {
            let mut clicks = self.0.lock().unwrap();
            if req["action"] == "click_at" {
                clicks.push(req);
                return Ok(json!({}));
            }
            let status = match clicks.len() {
                0 => "尚未核对".to_owned(),
                1 if self.1=="unchecked" => "尚未核对 · 第 0 项".to_owned(),
                1 if self.1=="failed" => "已核对失败 · 第 0 项".to_owned(),
                4 if self.1=="revoked" => "尚未核对 · 第 3 项".to_owned(),
                10 if self.1=="stale" => "已核对 · 第 8 项".to_owned(),
                10 if self.1=="false" => "尚未核对 · 第 8 项 · 已结束".to_owned(),
                10 => "已核对 · 第 8 项 · 已结束".to_owned(),
                n => format!("已核对 · 第 {} 项", n - 1),
            };
            let ui = format!("Button \"核对清单\" @ 200,200\nButton \"下一项\" @ 200,500\nButton \"结束检查\" @ 600,500\nStaticText \"{status}\" @ 200,700");
            Ok(json!({"app":"Google Chrome","frontmost":true,"pid":33,"window":44,
                "window_title":"清单 - Google Chrome","frame_revision":7,"supports_button_guard":true,
                "channel":"ax","logical_w":1000,"logical_h":1000,"jpeg":"eA==","changed":true,"ui_summary":ui}))
        }
        fn progress(&self, _:String, _:u32, _:u32) {}
    }
    for (case, written, plans) in [("ok",10,2), ("unchecked",1,1), ("failed",1,1),
        ("revoked",4,1), ("stale",10,2), ("false",10,2), ("premature",9,2), ("extra",9,2), ("wrong",0,1),
        ("ok",10,0), ("unchecked",1,0), ("failed",1,0), ("revoked",4,0), ("stale",10,0), ("false",10,0)] {
        let first = if case=="wrong" { "CLICK_LABEL 下一项" } else {
            "CLICK_LABEL 核对清单\nCLICK_LABEL 下一项\nDONE 不应执行"
        };
        let last = match case {
            "premature" => "DONE 错误声明",
            "extra" => "KEY return",
            _ => "CLICK_LABEL 结束检查\nDONE 仍需核实",
        };
        let client = Arc::new(MockModelClient::new(vec![
            vec![MockStep::Text(first.into())],
            vec![MockStep::Text(last.into())],
            vec![MockStep::Text("DONE 已结束".into())],
        ]));
        let mut cfg = ModelConfig::direct("test","local","");
        cfg.supports_vision = true;
        let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
        let sink = Review(Mutex::default(),case);
        let goal = "在 Chrome 的清单页先点一次核对清单，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。";
        let goal = if plans==0 { goal } else { goal.strip_prefix("在 Chrome 的清单页").unwrap() };
        let result = service.run_task(goal,None,14,&sink).await.unwrap();
        assert_eq!(result.driver_ms.contains_key("handoff_local_first"),plans==0,"{case}");
        assert_eq!(result.driver_ms.contains_key("handoff_local_finish"),plans==0 && written==10,"{case}");
        assert_eq!(client.seen.lock().unwrap().len(),plans,"{case}: {:?}",result.driver_ms);
        assert_eq!(sink.0.lock().unwrap().len(),written,"{case}");
        if case != "ok" {
            assert_eq!(result.desktop_status,DesktopStatus::NeedsInput,"{case}");
            assert!(!result.driver_ms.contains_key("handoff_final_verified"));
            if matches!(case,"unchecked"|"failed"|"revoked"|"stale"|"false") {
                assert_eq!(result.driver_ms["handoff_invalidated"].len(),1);
            }
            continue;
        }
        assert_eq!(result.driver_ms.get("handoff_verified").map(Vec::len),Some(1),"{:?}",result.driver_ms);
        assert_eq!(result.desktop_status,DesktopStatus::Completed);
        assert_eq!(result.driver_ms["handoff_final_verified"].len(),1);
        assert_eq!(result.driver_ms["local_advance"].len(),8);
        assert!(!result.driver_ms.contains_key("local_navigation_verified"));
        let calls = sink.0.lock().unwrap();
        assert_eq!(calls.len(),10);
        assert!(calls[1..9].iter().all(|a|a["expected_button"]=="下一项" && a[if cfg!(windows) { "window" } else { "frame_window" }]==44));
        assert_eq!(calls[0]["expected_button"],"核对清单");
        assert_eq!(calls[9]["expected_button"],"结束检查");
        assert_eq!(calls[9]["x"].as_f64(),Some(600.0));
    }
}

#[test]
fn counter_handoff_rejects_ambiguous_or_unrelated_proof() {
    let goal = "先点一次检查资料，然后点击下一项直到第 3 项，核实结果";
    let before = "Button \"检查资料\" @ 100,200\nButton \"下一项\" @ 500,600\nStaticText \"未检查\" @ 400,800";
    let g = FrameGeometry { frontmost:true, app:"Test".into(), pid:Some(1), window:Some(2),
        revision:Some(3), window_title:"Test".into(), logical_w:800., logical_h:900., ..Default::default() };
    let mut limits = controls::ClickLimits::default();
    limits.observe(goal,before);
    let mut h = limits.prepare_handoff(goal,&g,before).unwrap();
    h.phase = controls::Phase::Count(0);
    let after = before.replace("未检查","已检查 · 第 0 项");
    assert!(limits.handoff_step(&h,&g,&after,5).is_some());
    for status in ["未检查 · 第 0 项","已检查 · 第 1 项","已检查失败 · 第 0 项","已检查","已检查 · 第 0 项 · 等待"] {
        assert!(limits.handoff_step(&h,&g,&before.replace("未检查",status),5).is_none());
    }
    for tail in ["Button \"下一项\" @ 100,100","StaticText \"第 1 项\" @ 100,100","StaticText \"未检查\" @ 100,100"] {
        assert!(limits.handoff_step(&h,&g,&format!("{after}\n{tail}"),5).is_none());
    }
    assert!(limits.handoff_step(&h,&g,&after,2).is_none());
    let mut moved = g.clone();
    moved.revision = Some(4);
    assert!(limits.handoff_step(&h,&moved,&after,5).is_none());
    for bad in [goal.replace("然后","如果成功再"), goal.replace("检查资料","检查其他"),format!("不要{goal}"),
        goal.replace("核实结果","遇到异常就停"),format!("{goal}，不要继续")] {
        assert!(limits.prepare_handoff(&bad,&g,before).is_none());
    }
}

#[test]
fn local_review_needs_exact_scope_safe_labels_and_a_fresh_unique_button() {
    let g = FrameGeometry { frontmost:true, app:"Example".into(), pid:Some(4), window:Some(5),
        revision:Some(1), window_title:"批次 A".into(), logical_w:800., logical_h:900., ..Default::default() };
    let goal = "在 Example 的批次 A 页先点一次校验数据，再点下一项直到第 3 项，核对计数后点一次结束校验，检查已结束。";
    let ui = "Button \"校验数据\" @ 100,200\nButton \"下一项\" @ 500,600\nButton \"结束校验\" @ 600,300\nStaticText \"尚未校验\" @ 400,800";
    let mut limits = controls::ClickLimits::default();
    limits.observe(goal,ui);
    let mut h = limits.prepare_handoff(goal,&g,ui).unwrap();
    assert!(h.local_review);
    assert!(h.boundary_click(ui,4).is_none());
    assert!(h.boundary_click(ui,5).is_some());
    assert!(h.boundary_click(&format!("{ui}\nButton \"删除\" @ 105,202"),5).is_none());
    h.phase = controls::Phase::Count(3);
    assert!(h.boundary_click(ui,1).is_some());
    assert!(h.boundary_click(&format!("{ui}\nButton \"结束校验\" @ 300,100"),1).is_none());
    assert!(h.boundary_click(&ui.replace("结束校验","发送"),1).is_none());
    for (from,to) in [("批次 A","批次 B"),("在 Example 的批次 A 页",""),
        ("校验数据","校验数据并发送"),("结束校验","结束交易")] {
        let changed = if from=="批次 A" {ui.to_owned()} else {ui.replace(from,to)};
        assert!(!limits.prepare_handoff(&goal.replace(from,to),&g,&changed).is_some_and(|h| h.local_review));
    }
}

#[tokio::test]
async fn scoped_page_mismatch_never_reaches_planning_or_launch() {
    struct Target(&'static str, Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Target {
        async fn exec(&self, req: Value) -> Result<Value, String> {
            self.1.lock().unwrap().push(req.clone());
            if req["action"] == "focus" {
                assert_eq!(req["launch"],false);
                assert_eq!(req["expected_page"],"清单");
                return match self.0 {
                    "ambiguous" => Err("E_AMBIGUOUS_WINDOW".into()),
                    "missing" => Err("target_not_found".into()),
                    "changed" => Err("E_TARGET_MISMATCH".into()),
                    _ => Ok(json!({})),
                };
            }
            assert_eq!(req["op"],"frame");
            Ok(json!({"app":"Google Chrome","frontmost":true,"pid":11,"window":22,
                "window_title":self.0,"frame_revision":0,"supports_button_guard":true,
                "channel":"ax","logical_w":800,"logical_h":600,"jpeg":"eA==","ui_summary":""}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    for case in ["ambiguous","changed","missing","个人页面","清单",""] {
        let client = Arc::new(MockModelClient::new(vec![]));
        let mut cfg = ModelConfig::direct("test","local","");
        cfg.supports_vision = true;
        let service = observer(client.clone(),None,&cfg,MediaLimits::default(),None).unwrap();
        let sink = Target(case,Mutex::default());
        let out = service.run_task("在 Chrome 的清单页先点一次核对清单，再点下一项直到第 3 项。",
            Some("Google Chrome"),12,&sink).await.unwrap();
        assert_eq!(out.desktop_status,DesktopStatus::NeedsInput,"{case}");
        assert!(client.seen.lock().unwrap().is_empty());
        assert!(sink.1.lock().unwrap().len() <= 2);
    }
}
