//! Count a failed click only after observing the result on the next frame.
use super::*;

/// Acknowledgement is not completion. Consume an anchor only on a later observation.
#[derive(Default)]
pub(super) struct Verifier {
    pub pending: Option<FrameGeometry>,
    pub progress: Progress,
    pub navigation: NavigationGuard,
}

pub(super) enum Decision {
    Complete,
    Observe(Option<u64>),
    Plan,
}

impl Verifier {
    pub async fn evaluate(
        &mut self,
        observer: &Observer,
        goal: &str,
        geom: &FrameGeometry,
        frame_data: &Value,
        watch: &mut scheduler::Watch,
        sink: &dyn DesktopActionSink,
        record: &mut evidence::Record,
        history: &mut Vec<String>,
        round: u32,
        max_rounds: u32,
        run_deadline: std::time::Instant,
    ) -> Result<Decision, String> {
        if let Some(anchor) = self.pending.take() {
            match observer
                .verify_after_write(
                    goal,
                    &anchor,
                    geom,
                    frame_data,
                    watch,
                    sink,
                    record,
                    round,
                    max_rounds,
                    run_deadline,
                )
                .await?
            {
                decision::Verdict::Complete => return Ok(Decision::Complete),
                decision::Verdict::Refresh => {
                    history.push(
                        "Window changed during verification. Recheck without repeating the write."
                            .into(),
                    );
                    return Ok(Decision::Observe(None));
                }
                decision::Verdict::Wait if round < max_rounds => {
                    history.push("Verifier sees loading. Wait for a fresh frame; never repeat the previous write.".into());
                    return Ok(Decision::Observe(Some(240)));
                }
                decision::Verdict::Inspect => {
                    history.push("Verifier detected a possible error or approval dialog. Check the current frame, do not repeat the write or grant consent.".into());
                }
                decision::Verdict::Wait | decision::Verdict::Plan => {
                    history.push("Inspect the latest frame. Do not repeat the last write.".into())
                }
            }
        }

        Ok(Decision::Plan)
    }
}

// A navigation may be acknowledged even when no window changes. Bound retries
// independently of click tracking and preserve the guard across WAIT commands.
#[derive(Default)]
pub(super) struct NavigationGuard(Option<(StreamAction, FrameGeometry, u8)>);

impl NavigationGuard {
    pub(super) fn blocked(&mut self, action: &StreamAction, frame: &FrameGeometry) -> bool {
        use StreamAction::*;
        match action {
            Wait(_) => return false,
            Open(_) | Focus(_) | Navigate(_) | SwitchTab(_) => {}
            _ => { self.0 = None; return false; }
        }
        let count = match &self.0 {
            Some((last, before, n)) if last == action && before.pid == frame.pid
                && before.window == frame.window && before.app == frame.app
                && before.frontmost == frame.frontmost && before.window_title == frame.window_title =>
                n.saturating_add(1),
            _ => 1,
        };
        self.0 = Some((action.clone(), frame.clone(), count));
        count > 2
    }
}

#[test]
fn repeated_navigation_is_bounded_until_destination_changes() {
    let mut guard = NavigationGuard::default();
    let mut frame = FrameGeometry { pid:Some(2), window:Some(4), frontmost:true, ..Default::default() };
    for action in [StreamAction::Open("https://example.org".into()), StreamAction::Focus("chrome".into()),
        StreamAction::Navigate("https://example.org".into()), StreamAction::SwitchTab("Docs".into())] {
        assert!(!guard.blocked(&action,&frame));
        assert!(!guard.blocked(&StreamAction::Wait(100),&frame));
        assert!(!guard.blocked(&action,&frame));
        assert!(guard.blocked(&action,&frame));
        frame.window_title.push('x');
        assert!(!guard.blocked(&action,&frame));
    }
}

#[derive(Clone, Debug, PartialEq)]
enum TrackedAction {
    Click(f64, f64),
    Key(String),
    Scroll(bool), // true = down (dy < 0), false = up (dy >= 0)
}

#[derive(Default)]
pub(super) struct Progress {
    pending: Option<(FrameGeometry, String, TrackedAction)>,
    anchor: Option<TrackedAction>,
    same: u32,
    unchanged: u32,
    same_spot_same_ui: u32,
    total_same_ui: u32,
    scroll_dirs: Vec<bool>,
    /// Tracks recent (ui_summary hash, click point) states on the same (window, title)
    /// so A<->B toggle loops (e.g. menu open <-> close) are caught without ever
    /// false-positiving on genuine progressive clicks (`0 -> 1 -> 2 -> ...`).
    same_window_key: Option<(Option<i64>, String)>,
    seen_ui_hashes: Vec<u64>,
    recent_clicks: Vec<(f64, f64)>,
}

fn hash_ui(ui: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    ui.hash(&mut h);
    h.finish()
}

#[derive(Debug, PartialEq)]
pub(super) enum Signal { Continue, UnconfirmedClick, TryAnother, Stuck }

impl Progress {
    pub(super) fn dispatched(&mut self, geom: &FrameGeometry, frame: &Value, actions: &[StreamAction]) {
        if actions.is_empty() { return; }
        let ui = frame["ui_summary"].as_str().unwrap_or_default().to_owned();
        if actions.iter().all(|a| a.is_click_only() || matches!(a, StreamAction::Wait(_))) {
            if let Some(StreamAction::Click { x, y, .. }) = actions.iter().rev().find(|a| matches!(a, StreamAction::Click { .. })) {
                self.pending = Some((geom.clone(), ui, TrackedAction::Click(*x, *y)));
            }
        } else if actions.iter().all(|a| matches!(a, StreamAction::Key(_) | StreamAction::Wait(_))) {
            if let Some(StreamAction::Key(k)) = actions.iter().rev().find(|a| matches!(a, StreamAction::Key(_))) {
                self.pending = Some((geom.clone(), ui, TrackedAction::Key(k.to_ascii_lowercase())));
            }
        } else if actions.iter().all(|a| matches!(a, StreamAction::Scroll { .. } | StreamAction::Wait(_))) {
            if let Some(StreamAction::Scroll { dy, .. }) = actions.iter().rev().find(|a| matches!(a, StreamAction::Scroll { .. })) {
                self.pending = Some((geom.clone(), ui, TrackedAction::Scroll(*dy < 0)));
            }
        } else {
            *self = Self::default();
        }
    }

    pub(super) fn observe(&mut self, next: &FrameGeometry, frame: &Value, limit: u32) -> Signal {
        let Some((before, ui, act)) = self.pending.take() else { return Signal::Continue };
        let same_ui = before.same_window(next)
            && before.window_title == next.window_title
            && ui == frame["ui_summary"].as_str().unwrap_or_default();
        if limit == 0 || !same_ui {
            // Only flag a repeated click when `ui_summary` cycles back to a recently seen
            // state on the exact same window and title (e.g. menu open <-> close).
            let same_win_title = before.same_window(next) && before.window_title == next.window_title;
            let saved_key = if same_win_title { self.same_window_key.take() } else { None };
            let saved_hashes = if same_win_title { std::mem::take(&mut self.seen_ui_hashes) } else { Vec::new() };
            let saved_clicks = if same_win_title { std::mem::take(&mut self.recent_clicks) } else { Vec::new() };
            *self = Self::default();
            if limit > 0 && same_win_title {
                if let TrackedAction::Click(x, y) = act {
                    let key = (next.window, next.window_title.clone());
                    let next_ui = frame["ui_summary"].as_str().unwrap_or_default();
                    let next_hash = hash_ui(next_ui);
                    let before_hash = hash_ui(&ui);
                    if saved_key.as_ref() == Some(&key) {
                        self.seen_ui_hashes = saved_hashes;
                        self.recent_clicks = saved_clicks;
                    }
                    let cycled = self.seen_ui_hashes.contains(&next_hash);
                    if !self.seen_ui_hashes.contains(&before_hash) {
                        self.seen_ui_hashes.push(before_hash);
                    }
                    if !cycled {
                        self.seen_ui_hashes.push(next_hash);
                    }
                    if self.seen_ui_hashes.len() > 8 {
                        let drop_n = self.seen_ui_hashes.len() - 8;
                        self.seen_ui_hashes.drain(..drop_n);
                    }
                    self.same_window_key = Some(key);
                    self.recent_clicks.push((x, y));
                    if self.recent_clicks.len() > 8 {
                        self.recent_clicks.remove(0);
                    }
                    let near_pt = |a: (f64, f64), b: (f64, f64)| (a.0 - b.0).abs() <= 28.0 && (a.1 - b.1).abs() <= 28.0;
                    let rc = &self.recent_clicks;
                    if rc.len() >= 6 {
                        let n = rc.len();
                        if near_pt(rc[n - 6], rc[n - 4])
                            && near_pt(rc[n - 4], rc[n - 2])
                            && near_pt(rc[n - 5], rc[n - 3])
                            && near_pt(rc[n - 3], rc[n - 1])
                            && !near_pt(rc[n - 2], rc[n - 1])
                        {
                            return Signal::Stuck;
                        }
                    }
                    if rc.len() >= 4 {
                        let n = rc.len();
                        if near_pt(rc[n - 4], rc[n - 2])
                            && near_pt(rc[n - 3], rc[n - 1])
                            && !near_pt(rc[n - 2], rc[n - 1])
                        {
                            return Signal::TryAnother;
                        }
                    }
                    if cycled {
                        let hits = self.recent_clicks.iter()
                            .filter(|(px, py)| (x - px).abs() <= 28.0 && (y - py).abs() <= 28.0)
                            .count() as u32;
                        let stuck_at = limit.max(4);
                        if hits >= stuck_at {
                            return Signal::Stuck;
                        }
                        if hits == stuck_at.saturating_sub(2).max(2) {
                            return Signal::TryAnother;
                        }
                    } else if self.recent_clicks.len() > 6 {
                        let keep = self.recent_clicks.len() - 6;
                        self.recent_clicks.drain(..keep);
                    }
                }
            }
            return Signal::Continue;
        }
        if matches!(act, TrackedAction::Click(..)) && !ui.trim().is_empty()
            && before.frontmost && before.pid.is_some_and(|p| p > 0)
            && before.window.is_some_and(|w| w > 0) && before.revision.is_some()
            && frame["capture"] == "stream_timeout" && frame["changed"] == false
        {
            return Signal::UnconfirmedClick;
        }
        if let TrackedAction::Click(x, y) = act {
            let key = (next.window, next.window_title.clone());
            if self.same_window_key.as_ref() != Some(&key) {
                self.same_window_key = Some(key);
                self.seen_ui_hashes.clear();
                self.recent_clicks.clear();
            }
            let h = hash_ui(&ui);
            if !self.seen_ui_hashes.contains(&h) {
                self.seen_ui_hashes.push(h);
            }
            self.recent_clicks.push((x, y));
            if self.recent_clicks.len() > 8 {
                self.recent_clicks.remove(0);
            }
            let near_pt = |a: (f64, f64), b: (f64, f64)| (a.0 - b.0).abs() <= 28.0 && (a.1 - b.1).abs() <= 28.0;
            let same_row = |a: (f64, f64), b: (f64, f64)| (a.1 - b.1).abs() <= 14.0 && (a.0 - b.0).abs() <= 220.0;
            let rc = &self.recent_clicks;
            if rc.len() >= 2 && frame["changed"] == false {
                let n = rc.len();
                if same_row(rc[n - 2], rc[n - 1]) && !near_pt(rc[n - 2], rc[n - 1]) {
                    return Signal::TryAnother;
                }
            }
            if rc.len() >= 6 {
                let n = rc.len();
                if near_pt(rc[n - 6], rc[n - 4])
                    && near_pt(rc[n - 4], rc[n - 2])
                    && near_pt(rc[n - 5], rc[n - 3])
                    && near_pt(rc[n - 3], rc[n - 1])
                    && !near_pt(rc[n - 2], rc[n - 1])
                {
                    return Signal::Stuck;
                }
            }
            if rc.len() >= 4 {
                let n = rc.len();
                if near_pt(rc[n - 4], rc[n - 2])
                    && near_pt(rc[n - 3], rc[n - 1])
                    && !near_pt(rc[n - 2], rc[n - 1])
                {
                    return Signal::TryAnother;
                }
            }
        }
        if let TrackedAction::Scroll(down) = act {
            self.scroll_dirs.push(down);
            if self.scroll_dirs.len() > 4 {
                self.scroll_dirs.remove(0);
            }
            let oscillating = self.scroll_dirs.len() >= 3
                && self.scroll_dirs[self.scroll_dirs.len() - 3..]
                    .windows(2)
                    .all(|w| w[0] != w[1]);
            if oscillating {
                self.scroll_dirs.clear();
                return Signal::TryAnother;
            }
            if frame["changed"] == false {
                self.unchanged += 1;
                if self.unchanged >= 3 {
                    self.unchanged = 0;
                    return Signal::TryAnother;
                }
            } else {
                self.unchanged = 0;
            }
            return Signal::Continue;
        }
        self.scroll_dirs.clear();
        self.total_same_ui += 1;
        let near = match (&self.anchor, &act) {
            (Some(TrackedAction::Click(px, py)), TrackedAction::Click(x, y)) => {
                (x - px).abs() <= 28.0 && (y - py).abs() <= 28.0
            }
            (Some(TrackedAction::Key(pk)), TrackedAction::Key(k)) => pk == k,
            _ => false,
        };
        if near {
            self.same_spot_same_ui += 1;
        } else {
            self.anchor = Some(act.clone());
            self.same_spot_same_ui = 1;
        }
        let eff_limit = match act {
            TrackedAction::Key(_) => limit.min(4),
            TrackedAction::Click(_, _) => limit,
            TrackedAction::Scroll(_) => return Signal::Continue,
        };
        if self.total_same_ui >= limit + 2 {
            return Signal::Stuck;
        }
        if frame["changed"] != false {
            self.unchanged = 0;
            self.same = 0;
            if self.same_spot_same_ui >= eff_limit {
                return Signal::Stuck;
            }
            if self.same_spot_same_ui == (eff_limit / 2).max(2) {
                return Signal::TryAnother;
            }
            return Signal::Continue;
        }
        self.unchanged += 1;
        self.same = self.same_spot_same_ui;
        if self.same >= eff_limit || self.unchanged >= eff_limit + 2 { Signal::Stuck }
        else if self.same == (eff_limit / 2).max(2) { Signal::TryAnother }
        else { Signal::Continue }
    }
}

impl FrameGeometry {
    pub(super) fn same_window(&self, next: &Self) -> bool {
        next.frontmost && self.pid == next.pid && self.window == next.window
            && self.revision == next.revision && self.origin_x == next.origin_x && self.origin_y == next.origin_y
            && self.logical_w == next.logical_w && self.logical_h == next.logical_h
    }
}

#[test]
fn alternating_two_point_clicks_are_stopped() {
    let mut tracker = Progress::default();
    let g = FrameGeometry { frontmost: true, window: Some(1), window_title: "Gmail".into(), ..Default::default() };
    let a = [StreamAction::Click { x: 636., y: 939., kind: "click_at" }];
    let b = [StreamAction::Click { x: 645., y: 618., kind: "click_at" }];
    let mut signals = Vec::new();
    for i in 0..6 {
        let act = if i % 2 == 0 { &a } else { &b };
        tracker.dispatched(&g, &json!({}), act);
        signals.push(tracker.observe(&g, &json!({"changed": true}), 5));
    }
    assert_eq!(signals[3], Signal::TryAnother);
    assert_eq!(signals[5], Signal::Stuck);
}

#[test]
fn same_row_unchanged_clicks_prompt_try_another() {
    let mut tracker = Progress::default();
    let g = FrameGeometry { frontmost: true, window: Some(1), window_title: "Gmail".into(), ..Default::default() };
    let c1 = [StreamAction::Click { x: 654., y: 398., kind: "click_at" }];
    let c2 = [StreamAction::Click { x: 733., y: 401., kind: "click_at" }];
    tracker.dispatched(&g, &json!({}), &c1);
    assert_eq!(tracker.observe(&g, &json!({"changed": false}), 5), Signal::Continue);
    tracker.dispatched(&g, &json!({}), &c2);
    assert_eq!(tracker.observe(&g, &json!({"changed": false}), 5), Signal::TryAnother);
}

#[test]
fn clicks_with_actual_progress_do_not_stall() {
    let mut tracker = Progress::default();
    let g = FrameGeometry { frontmost:true, ..Default::default() };
    let click = [StreamAction::Click{x:10.,y:20.,kind:"click_at"}];
    for n in 0..10 {
        tracker.dispatched(&g, &json!({}), &click);
        assert_eq!(tracker.observe(&g,&json!({"changed":n%2==0,"ui_summary":n.to_string()}),2), Signal::Continue);
    }
    for expected in [Signal::Continue, Signal::Stuck] {
        tracker.dispatched(&g,&json!({}),&click);
        assert_eq!(tracker.observe(&g,&json!({"changed":false}),2),expected);
    }
}

#[test]
fn scroll_oscillation_requests_strategy_change_without_killing_run() {
    let mut tracker = Progress::default();
    let g = FrameGeometry { frontmost: true, ..Default::default() };
    let down = [StreamAction::Scroll { x: None, y: None, dy: -600 }];
    let up = [StreamAction::Scroll { x: None, y: None, dy: 600 }];
    for (act, expected) in [
        (&down, Signal::Continue),
        (&up, Signal::Continue),
        (&down, Signal::TryAnother),
    ] {
        tracker.dispatched(&g, &json!({}), act);
        assert_eq!(tracker.observe(&g, &json!({"changed": true}), 4), expected);
    }
}

#[test]
fn toggle_loop_clicks_with_alternating_ui_summary_are_stopped() {
    let mut tracker = Progress::default();
    let g = FrameGeometry {
        frontmost: true,
        window: Some(42),
        window_title: "隐私与安全".into(),
        ..Default::default()
    };
    let click = [StreamAction::Click { x: 60.0, y: 56.0, kind: "click_at" }];
    let mut signals = Vec::new();
    for i in 0..8 {
        let before = json!({"ui_summary": if i % 2 == 0 { "menu_closed" } else { "menu_open" }});
        let after = json!({"changed": true, "ui_summary": if i % 2 == 0 { "menu_open" } else { "menu_closed" }});
        tracker.dispatched(&g, &before, &click);
        let sig = tracker.observe(&g, &after, 6);
        let stuck = sig == Signal::Stuck;
        signals.push(sig);
        if stuck { break; }
    }
    assert!(signals.contains(&Signal::TryAnother), "{signals:?}");
    assert_eq!(signals.last(), Some(&Signal::Stuck), "{signals:?}");
}

#[test]
fn unchanged_click_needs_both_visual_and_control_evidence() {
    let g = FrameGeometry { frontmost:true,pid:Some(1),window:Some(2),revision:Some(3),..Default::default() };
    let click = [StreamAction::Click{x:12.,y:42.,kind:"click_at"}];
    for (changed, ui, expected) in [(false,"button",Signal::UnconfirmedClick),
        (true,"button",Signal::Continue),(false,"new result",Signal::Continue)] {
        let mut progress = Progress::default();
        progress.dispatched(&g,&json!({"ui_summary":"button"}),&click);
        assert_eq!(progress.observe(&g,&json!({"ui_summary":ui,"capture":"stream_timeout","changed":changed}),4),expected);
    }
}
