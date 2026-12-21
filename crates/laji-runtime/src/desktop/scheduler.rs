//! Multiplex planning and observation within one run. The stream reader is
//! independent; only the owner of this scheduler can dispatch a write.
use super::*;
use tokio::time::Instant;

pub(super) struct Watch {
    request: Option<Value>,
    due: Instant,
    dynamic_title: Option<String>,
    pixels_changed: bool,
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
        Self { request, observation, events:None, dynamic_title:None, pixels_changed:false, due:Instant::now()+Duration::from_millis(650) }
    }

    // A moving banner can keep invalidating the same plan. Keep checking the
    // window and pause state, and prohibit all coordinate and text commands.
    pub(super) fn dynamic(&mut self, title:&str) {
        if !title.is_empty() { self.dynamic_title = Some(title.to_owned()); }
    }

    pub(super) fn allows(&self, action:&StreamAction) -> bool {
        // An event can land between receiving a chunk and parsing its lines.
        if let (Some(rx),Some(token)) = (&self.events,self.observation) {
            if *rx.borrow() >= token { return false; }
        }
        if !self.pixels_changed { return true; }
        match action {
            StreamAction::Key(key) => matches!(key.to_ascii_lowercase().as_str(),
                "cmd+t"|"ctrl+t"|"pagedown"|"pageup"),
            StreamAction::SwitchTab(_) | StreamAction::Wait(_) | StreamAction::WaitFor(_)
                | StreamAction::AskUser(_) | StreamAction::Blocked(_) => true,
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
                        if self.dynamic_title.is_none() { return Ok(None); }
                    }
                    // A probe must complete before a write touches the shared IPC channel.
                    match sink.exec(req.clone()).await {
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
                    self.due = Instant::now()+Duration::from_millis(650);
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
