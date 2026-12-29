//! Multiplex planning and observation within one run. The stream reader is
//! independent; only the owner of this scheduler can dispatch a write.
use super::*;
use tokio::time::Instant;

pub(super) struct Watch {
    request: Option<Value>,
    due: Instant,
    probe_interval: Duration,
    dynamic_title: Option<String>,
    pixels_changed: bool,
    editor_destination: Option<String>,
    observation: Option<u64>,
    events: Option<watch::Receiver<u64>>,
}

impl Watch {
    pub(super) fn new(frame:&Value, geom:&FrameGeometry) -> Self {
        let request = (frame["supports_probe"] == true && geom.frontmost
            && geom.window.is_some_and(|w| w > 0) && geom.pid.is_some_and(|p| p > 0)
            && geom.revision.is_some()).then(|| geom.bind_write(json!({
                "op":"frame", "probe":true, "app":geom.pid.unwrap().to_string(),
                "max_edge":1024, "include_ui":false, "wait_change":false,
            })));
        let observation = frame["observation"].as_u64().filter(|token| *token > 0 && request.is_some());
        // A cold fallback can have pixels but no native invalidation channel.
        // Probe once early while planning. Keep the usual watchdog on healthy streams.
        let cold = observation.is_none() && frame["armed"] == false
            && frame["observation_state"] == "stream_unavailable";
        let probe_interval = Duration::from_millis(if completion::is_browser(&geom.app) { 1200 } else { 650 });
        let due = Instant::now() + if cold { Duration::from_millis(120) } else { probe_interval };
        Self { request, observation, events:None, dynamic_title:None, editor_destination:None, pixels_changed:false, due, probe_interval }
    }

    // A moving banner can keep invalidating the same plan. Keep checking the
    // window and pause state, and prohibit all coordinate and text commands.
    pub(super) fn dynamic(&mut self, title:&str) {
        if !title.is_empty() {
            self.dynamic_title = Some(title.to_owned());
            self.probe_interval = Duration::from_millis(650);
            self.due = self.due.min(Instant::now() + self.probe_interval);
        }
    }

    pub(super) fn read_editor(&mut self, destination:&str) {
        self.editor_destination = Some(destination.to_owned());
    }

    pub(super) fn allows(&self, action:&StreamAction) -> bool {
        // An event can land between receiving a chunk and parsing its lines.
        if let (Some(rx),Some(token)) = (&self.events,self.observation) {
            if *rx.borrow() >= token { return false; }
        }
        if !self.pixels_changed { return true; }
        if let Some(dest) = &self.editor_destination {
            return match action {
                StreamAction::Focus(app) => completion::same_app(app,dest),
                StreamAction::Note(_) | StreamAction::AskUser(_) | StreamAction::Blocked(_) => true,
                _ => false,
            };
        }
        match action {
            StreamAction::Key(key) => matches!(key.to_ascii_lowercase().as_str(),
                "cmd+t"|"ctrl+t"|"cmd+w"|"ctrl+w"|"cmd+m"|"space"|"escape"|"pagedown"|"pageup"),
            StreamAction::Focus(_) | StreamAction::SwitchTab(_) | StreamAction::Wait(_)
                | StreamAction::WaitFor(_) | StreamAction::AskUser(_) | StreamAction::Blocked(_) => true,
            _ => false,
        }
    }

    pub(super) fn subscribe(&mut self, sink:&dyn DesktopActionSink) {
        if self.observation.is_some() { self.events = sink.scene_events(); }
    }

    pub(super) fn disarm(&mut self) {
        self.request = None;
        self.events = None;
    }

    // Keep the watchdog for user takeover, window moves, popovers outside the
    // stream and legacy drivers. A closed channel never spins or permits a write.
    async fn wake(events:&mut Option<watch::Receiver<u64>>, token:Option<u64>, due:Instant) -> bool {
        if let (Some(rx),Some(token)) = (events.as_mut(),token) {
            tokio::select! {
                biased;
                result = rx.wait_for(|value| *value >= token) => {
                    if result.is_ok() { return true; }
                }
                _ = tokio::time::sleep_until(due) => return false,
            }
            *events = None;
        }
        tokio::time::sleep_until(due).await;
        false
    }

    pub(super) async fn until<F:std::future::Future>(
        &mut self, sink:&dyn DesktopActionSink, pending:F
    ) -> Result<Option<F::Output>,String> {
        tokio::pin!(pending);
        loop {
            let Some(req) = self.request.as_ref() else { return Ok(Some(pending.await)) };
            tokio::select! {
                biased;
                pushed = Self::wake(&mut self.events,self.observation,self.due) => {
                    if pushed {
                        self.events = None;
                        tracing::debug!("native scene change during planning");
                        if self.dynamic_title.is_none() && self.editor_destination.is_none() { return Ok(None); }
                    }
                    // A probe must complete before a write touches the shared IPC channel.
                    match sink.exec(req.clone()).await {
                        Ok(response) if self.editor_destination.is_some() => {
                            // Verify the original document on every probe, even
                            // when the invalidating frame was only transient.
                            if response["editor_content_stable"] != true { return Ok(None); }
                            self.pixels_changed |= pushed || response["scene_changed"] != false;
                        }
                        Ok(response) if self.dynamic_title.is_some() &&
                            response["window_title"].as_str() != self.dynamic_title.as_deref() => return Ok(None),
                        Ok(response) if response["scene_changed"] == false => {}
                        Ok(response) if self.dynamic_title.is_some() && response["scene_changed"] == true => {
                            self.pixels_changed = true;
                        }
                        Ok(_) => return Ok(None),
                        Err(e) if !is_fatal_interrupt(&e) && e.contains("E_REOBSERVE") => return Ok(None),
                        Err(e) => return Err(e),
                    }
                    self.due = Instant::now()+self.probe_interval;
                }
                result = &mut pending => return Ok(Some(result)),
            }
        }
    }
}

#[tokio::test(start_paused=true)]
async fn native_change_preempts_inference_without_polling() {
    struct Sink(watch::Receiver<u64>);
    #[async_trait::async_trait]
    impl DesktopActionSink for Sink {
        fn scene_events(&self) -> Option<watch::Receiver<u64>> { Some(self.0.clone()) }
        async fn exec(&self, _:Value) -> Result<Value,String> { panic!("unexpected periodic probe") }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let (tx,rx) = watch::channel(6);
    let sink = Sink(rx);
    let geom = FrameGeometry{frontmost:true,pid:Some(1),window:Some(2),revision:Some(3),..Default::default()};
    let mut monitor = Watch::new(&json!({"supports_probe":true,"observation":7}),&geom);
    monitor.subscribe(&sink);
    assert_eq!(monitor.until(&sink,async {1}).await.unwrap(),Some(1));
    let start = Instant::now();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(35)).await;
        tx.send_replace(7);
    });
    assert!(monitor.until(&sink,tokio::time::sleep(Duration::from_secs(4))).await.unwrap().is_none());
    assert!(start.elapsed() < Duration::from_millis(100));
    monitor.disarm();
    assert_eq!(monitor.until(&sink,async {2}).await.unwrap(),Some(2));
}

#[tokio::test(start_paused=true)]
async fn cold_unarmed_frame_invalidates_before_slow_plan() {
    struct Cold;
    #[async_trait::async_trait]
    impl DesktopActionSink for Cold {
        async fn exec(&self, req:Value) -> Result<Value,String> {
            assert_eq!(req["probe"],true);
            assert_eq!(req["frame_pid"],7);
            assert_eq!(req["frame_revision"],3);
            Ok(json!({"scene_changed":true}))
        }
        fn progress(&self,_:String,_:u32,_:u32) {}
    }
    let geom = FrameGeometry{frontmost:true,pid:Some(7),window:Some(2),revision:Some(3),..Default::default()};
    let mut monitor = Watch::new(&json!({"supports_probe":true,"observation":0,
        "armed":false,"observation_state":"stream_unavailable"}),&geom);
    let start = Instant::now();
    let result = monitor.until(&Cold,tokio::time::sleep(Duration::from_millis(300))).await.unwrap();
    assert!(result.is_none());
    assert!(start.elapsed() < Duration::from_millis(200));
}

#[tokio::test(start_paused=true)]
async fn editor_repaint_can_only_record_and_leave_for_requested_destination() {
    struct Editor(bool);
    #[async_trait::async_trait]
    impl DesktopActionSink for Editor {
        async fn exec(&self,_:Value)->Result<Value,String>{
            Ok(json!({"editor_content_stable":self.0,"scene_changed":true}))
        }
        fn progress(&self,_:String,_:u32,_:u32){}
    }
    for stable in [true,false] {
        let geom=FrameGeometry{frontmost:true,pid:Some(1),window:Some(2),revision:Some(3),..Default::default()};
        let mut monitor=Watch::new(&json!({"supports_probe":true}),&geom);
        monitor.read_editor("Google Chrome");
        let result=monitor.until(&Editor(stable),tokio::time::sleep(Duration::from_secs(2))).await.unwrap();
        assert_eq!(result.is_some(),stable);
        if stable {
            assert!(monitor.allows(&StreamAction::Note("department=test".into())));
            assert!(monitor.allows(&StreamAction::Focus("Chrome".into())));
            assert!(!monitor.allows(&StreamAction::Focus("Safari".into())));
            assert!(!monitor.allows(&StreamAction::Type("x".into())));
            assert!(!monitor.allows(&StreamAction::Done("ok".into())));
        }
    }
}
