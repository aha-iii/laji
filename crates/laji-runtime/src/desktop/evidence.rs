//! Per-invocation data, independent of the rolling action log. No global fact cache.
use laji_core::ports::checkpoint::DesktopSample;
use laji_core::{ModelChunk, ModelConfig};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NoteError {
    /// Format/key/value/limit problem — never saved, safe to report back to the planner.
    Recoverable(&'static str),
    /// Sensitive keyword detected — never saved, report back without killing research runs.
    Sensitive(&'static str),
    /// Conflicting value for an immutable identity/destination field — pause for user confirmation.
    Conflict(&'static str),
}

impl NoteError {
    pub fn message(self) -> &'static str {
        match self {
            Self::Recoverable(msg) | Self::Sensitive(msg) | Self::Conflict(msg) => msg,
        }
    }
}

/// Destination / identity fields that must stay immutable once recorded so a later
/// hallucination or stale screen cannot silently redirect emails or messages.
fn is_immutable_fact_key(key: &str) -> bool {
    matches!(
        key,
        "email"
            | "work_email"
            | "user_email"
            | "recipient"
            | "recipient_email"
            | "to"
            | "cc"
            | "bcc"
            | "phone"
            | "mobile"
            | "account"
    )
}

#[derive(Default)]
pub(super) struct Record {
    pub facts: BTreeMap<String, String>,
    pub samples: Vec<DesktopSample>,
}

impl Record {
    // References are keys only. A partial value must never select a fact.
    pub fn lookup(&self, reference: &str) -> Option<(&String, &String)> {
        let key = reference.trim();
        let key = key.strip_prefix('$').unwrap_or(key);
        let key = key.strip_prefix('<').and_then(|k| k.strip_suffix('>')).unwrap_or(key);
        let key = key.to_ascii_lowercase().replace('-', "_");
        self.facts.get_key_value(&key)
    }

    pub fn note(&mut self, raw: &str) -> Result<(), NoteError> {
        let (key, value) = raw
            .split_once('=')
            .ok_or(NoteError::Recoverable("NOTE 格式无效，请使用 NOTE key=value。"))?;
        let key = key.trim().to_ascii_lowercase().replace('-', "_");
        let value = value.trim();
        if key.is_empty()
            || key.len() > 32
            || !key.as_bytes()[0].is_ascii_alphabetic()
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(NoteError::Recoverable("NOTE 字段名无效，请使用字母开头的字母/数字/下划线（≤32字符）。"));
        }
        if value.is_empty() || value.len() > 320 || value.chars().any(char::is_control) {
            return Err(NoteError::Recoverable("NOTE 内容为空、含控制字符或超过 320 字节，未保存。"));
        }
        if ["password", "passcode", "secret", "token", "api_key", "cookie", "otp", "密码", "验证码"]
            .iter()
            .any(|k| key.contains(k) || value.to_ascii_lowercase().contains(k))
        {
            return Err(NoteError::Sensitive("疑似包含敏感凭据，未保存。"));
        }
        if let Some(old) = self.facts.get(&key) {
            // A self-reference or a mailto: wrapper is not a new destination.
            // Never replace a saved address or normalize the local part's case.
            if value == format!("${key}") || (old.contains('@') && value.strip_prefix("mailto:") == Some(old.as_str())) {
                return Ok(());
            }
            if old != value && is_immutable_fact_key(&key) {
                return Err(NoteError::Conflict("同一关键字段出现冲突，请核对对象后再继续。"));
            }
            // General research / draft notes (e.g. repo1, summary, stars) are safely updatable.
            self.facts.insert(key, value.to_owned());
            return Ok(());
        }
        if self.facts.len() >= 12 {
            return Err(NoteError::Recoverable("已达本次任务的事实记录上限（12 条），可更新已有字段。"));
        }
        self.facts.insert(key, value.to_owned());
        Ok(())
    }

    pub fn begin(&mut self, cfg: &ModelConfig, role: &str, round: u32) -> &mut DesktopSample {
        self.samples.push(DesktopSample {
            role: role.into(), round, model: cfg.model_id.clone(), bucket: "unknown".into(),
            ..Default::default()
        });
        self.samples.last_mut().unwrap()
    }
}

// Recent live planner observations only. Never key on or store credentials.
type Key = (String, String, String, String, Option<bool>, Option<Vec<laji_core::ports::model::DesktopReasoning>>);
type History = HashMap<Key, VecDeque<Option<u64>>>;
fn history() -> &'static Mutex<History> {
    static HISTORY: OnceLock<Mutex<History>> = OnceLock::new();
    HISTORY.get_or_init(Default::default)
}
fn key(p: &ModelConfig) -> Key {
    (p.profile.clone(), p.provider.clone(), p.base_url.clone(), p.model_id.clone(), p.adapter.desktop_stream, p.adapter.desktop_reasoning.clone())
}

pub(super) fn calibrated(cfg:&ModelConfig, times:Vec<u64>) {
    if times.len()!=3 { return; }
    if let Ok(mut h) = history().lock() {
        if h.len() < 128 { h.entry(key(cfg)).or_insert_with(||times.into_iter().map(Some).collect()); }
    }
}

pub(super) fn eligible(cfg: &ModelConfig) -> bool {
    fast_median(cfg).is_some()
}

pub(super) fn fast_median(cfg: &ModelConfig) -> Option<u64> {
    let h = history().lock().ok()?;
    let records = h.get(&key(cfg))?;
    if records.len() < 3 || records.iter().any(Option::is_none) { return None; }
    let mut times: Vec<_> = records.iter().flatten().copied().collect();
    times.sort_unstable();
    let median = times[times.len()/2];
    (median <= 750).then_some(median)
}

pub(super) fn observe(sample: &mut DesktopSample, cfg: &ModelConfig, start: Instant, chunk: &ModelChunk) {
    match chunk {
        ModelChunk::TextDelta(t) if !t.trim().is_empty() && sample.ttft_ms.is_none() => {
            sample.ttft_ms = Some(start.elapsed().as_millis() as u64);
        }
        ModelChunk::ReasoningDelta(t) if t.is_empty() => {}
        ModelChunk::ReasoningDelta(_) | ModelChunk::RedactedThinking(_) | ModelChunk::ReasoningSignature(_) => {
            sample.reasoning_seen = true;
            sample.bucket = "reasoning".into();
        }
        ModelChunk::Done { usage } => {
            sample.usage = Some(usage.clone());
            sample.reasoning_tokens = usage.reasoning_tokens;
            sample.bucket = if usage.cached { "cached" }
                else if sample.reasoning_seen || usage.reasoning_tokens.unwrap_or(0) > 0 { "reasoning" }
                else if usage.reasoning_tokens == Some(0) && !usage.estimated { "non_reasoning" }
                else { "unknown" }.into();
            tracing::info!(role=%sample.role, round=sample.round, model=%sample.model,
                ttft_ms=?sample.ttft_ms, reasoning_tokens=?sample.reasoning_tokens,
                bucket=%sample.bucket, "desktop model sample");
            if sample.role == "planner" && !usage.cached {
                if let Ok(mut h) = history().lock() {
                    if h.len() >= 128 && !h.contains_key(&key(cfg)) { h.clear(); }
                    let recent = h.entry(key(cfg)).or_default();
                    if recent.len() == 8 { recent.pop_front(); }
                    recent.push_back(if sample.bucket == "non_reasoning" { sample.ttft_ms } else { None });
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn note_bounds_and_conflicts() {
        let mut r = Record::default();
        assert!(matches!(r.note("missing"), Err(NoteError::Recoverable(_))));
        assert!(matches!(r.note("a="), Err(NoteError::Recoverable(_))));
        assert!(matches!(r.note("a=b\nCLICK 1 2"), Err(NoteError::Recoverable(_))));
        assert!(matches!(r.note("a b=c"), Err(NoteError::Recoverable(_))));
        assert!(matches!(r.note("token=abc"), Err(NoteError::Sensitive(_))));

        // Identity/destination fields remain immutable and conflict-checked.
        r.note("email=a@example.org").unwrap();
        assert!(matches!(r.note("email=b@example.org"), Err(NoteError::Conflict(_))));
        assert_eq!(r.facts["email"], "a@example.org");

        // General research/draft notes normalize hyphens and allow incremental updates.
        r.note("agent-desktop_core=ax-tree").unwrap();
        assert_eq!(r.facts["agent_desktop_core"], "ax-tree");
        assert_eq!(r.lookup("agent-desktop_core").unwrap().1, "ax-tree");
        r.note("repo1=agent-desktop").unwrap();
        r.note("repo1=agent-desktop (1.2k stars)").unwrap();
        assert_eq!(r.facts["repo1"], "agent-desktop (1.2k stars)");

        for i in 1..10 { r.note(&format!("k{i}=value")).unwrap(); }
        assert!(matches!(r.note("overflow=extra"), Err(NoteError::Recoverable(_))));
    }
    #[test]
    fn admission_requires_measured_non_reasoning() {
        for (id,ms,reported,seen,accept) in [
            ("slow-flash", 2400,Some(0),false,false), ("hidden-flash",200,None,false,false),
            ("forced-flash",300,Some(12),false,false), ("seen-flash",100,Some(0),true,false),
            ("unnamed",300,Some(0),false,true)
        ] {
            let cfg = ModelConfig::direct("test",id,"measurement");
            for _ in 0..3 {
                let mut record=Record::default();
                let sample=record.begin(&cfg,"planner",1);
                sample.ttft_ms=Some(ms);
                if seen { observe(sample,&cfg,Instant::now(),&ModelChunk::ReasoningDelta("x".into())); }
                observe(sample,&cfg,Instant::now(),&ModelChunk::Done {
                    usage:laji_core::TokenUsage {reasoning_tokens:reported,..Default::default()}
                });
            }
            assert_eq!(eligible(&cfg),accept,"{id}");
        }
    }
}

// This clock starts when the desktop session begins, not when a chat was sent.
// Recording only successful native acknowledgments excludes WAIT, focus, probes
// and rejected writes. It says nothing about whether a page actually loaded.
pub(super) struct MeasuredSink<'a> {
    pub(super) journal: Mutex<super::session::Journal>,
    inner: &'a dyn super::DesktopActionSink,
    approval_deadline: Instant,
    started: Instant,
    first: OnceLock<u64>,
    epoch_ms: u64,
    pub(super) bind_source: bool,
    source: OnceLock<String>,
    round: std::sync::atomic::AtomicU32,
    last_ack: Mutex<Option<(Instant,u32,bool)>>,
    timings: Mutex<BTreeMap<String, Vec<u64>>>,
}

impl<'a> MeasuredSink<'a> {
    pub(super) fn new(inner:&'a dyn super::DesktopActionSink, budget_secs:u64) -> Self {
        let approval_deadline = Instant::now() + std::time::Duration::from_secs(budget_secs);
        let epoch_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default().as_millis() as u64;
        Self { journal: Default::default(), inner, approval_deadline, started:Instant::now(), first:OnceLock::new(),
            epoch_ms, bind_source:false, source:OnceLock::new(), round:Default::default(), last_ack:Mutex::default(), timings:Mutex::default() }
    }
    pub(super) fn begin_round(&self, round:u32) {
        self.round.store(round,std::sync::atomic::Ordering::Relaxed);
    }
    pub(super) fn verified_field(&self, round:u32) -> bool {
        self.last_ack.lock().ok().is_some_and(|last| matches!(*last,Some((_,r,true)) if r==round))
    }
    pub(super) fn mark(&self, name:&str) {
        self.metric(name,self.started.elapsed().as_millis() as u64);
    }
    pub(super) fn metric(&self, name:&str, value:u64) {
        if let Ok(mut metrics) = self.timings.lock() {
            let slot = metrics.entry(name.to_owned()).or_default();
            if slot.len() < 200 { slot.push(value); }
        }
    }
    pub(super) fn timings(&self) -> BTreeMap<String,Vec<u64>> {
        let mut metrics = self.timings.lock().map(|mut map|std::mem::take(&mut *map)).unwrap_or_default();
        metrics.entry("repeat_prevented".into()).or_default();
        metrics.entry("local_advance".into()).or_default();
        metrics.insert("session_epoch".into(),vec![self.epoch_ms]);
        metrics.insert("session_elapsed".into(),vec![self.started.elapsed().as_millis() as u64]);
        metrics
    }
    pub(super) fn source_missing(&self) -> bool { self.bind_source && self.source.get().is_none() }
    pub(super) fn first_ack(&self) -> Option<u64> { self.first.get().copied() }
}

#[async_trait::async_trait]
impl super::DesktopActionSink for MeasuredSink<'_> {
    fn resume_session(&self) -> bool { self.inner.resume_session() }
    fn existing_tab(&self) -> Option<&str> { self.inner.existing_tab() }
    fn scene_events(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        self.inner.scene_events()
    }
    async fn exec(&self, request:serde_json::Value) -> Result<serde_json::Value,String> {
        // Never extend an authorization prompt into the final verification grace period.
        let request = if cfg!(target_os="macos") && request["op"] == "write" {
            let left = self.approval_deadline.saturating_duration_since(Instant::now()).as_millis();
            let mut bounded = request;
            let cap = bounded["timeout_ms"].as_u64().unwrap_or(15000);
            bounded["timeout_ms"] = serde_json::json!(left.min(cap as u128).min(15000) as u64);
            bounded
        } else { request };
        let count = request["op"] == "open" ||
            (request["op"] == "write" && request["action"] != "focus");
        let fill = request["action"] == "fill_empty";
        let typing = request["action"] == "type";
        let guarded = request["require_empty"] == true;
        let phase = match (request["op"].as_str(),request["action"].as_str()) {
            (Some("frame"),_) if request["probe"] == true => "probe",
            (Some("frame"),_) => "frame",
            (Some("write"),Some("focus")) => "focus",
            (Some("write"),Some("fill_empty")) => "fill",
            (Some("write"),Some("type")) => "type",
            (Some("write"),Some("key")) => "key",
            (Some("write"),Some("click_at")) => "click",
            (Some("open"),_) => "open",
            (Some("discover_tabs"),_) => "discover_tabs",
            (Some("write"),Some("switch_tab")) => "switch_tab",
            _ => "other",
        };
        let begin = Instant::now();
        let mut request = request;
        if self.bind_source {
            if let Some(token) = self.source.get() {
                request["source_binding"] = serde_json::json!(token);
            } else if request["op"] == "frame" && request["probe"] != true {
                request["bind_read_source"] = serde_json::json!(true);
            }
        }
        let frame_budget = (phase == "frame" && request["wait_change"] == true)
            .then(|| request["timeout_ms"].as_u64()).flatten();
        let invalidates = matches!(request["op"].as_str(), Some("open" | "write" | "sequence"));
        let action = request["action"].as_str().unwrap_or(phase).to_owned();
        if invalidates {
            if let Ok(mut journal) = self.journal.lock() { journal.frame = None; }
        }
        let result = self.inner.exec(request).await;
        if let Ok(mut journal) = self.journal.lock() {
            if phase == "frame" {
                journal.frame = result.as_ref().ok().map(super::FrameGeometry::from_value);
            }
            if invalidates && result.is_ok() { journal.push(action); }
        }
        if self.bind_source && self.source.get().is_none() {
            if let Ok(frame) = &result {
                if let Some(token) = frame["source_binding"].as_str().filter(|t| !t.is_empty()) {
                    let _ = self.source.set(token.to_owned());
                    self.mark("source_bound");
                    if frame["source_file_bound"] == true { self.mark("source_file_bound"); }
                }
            }
        }
        if result.as_ref().is_err_and(|e|e.contains("E_SOURCE_CHANGED")) {
            self.mark("source_invalidated");
        }
        let reply = result.as_ref().ok();
        let ack = Instant::now();
        let elapsed = ack.duration_since(begin).as_millis() as u64;
        if let Some(budget) = frame_budget {
            if let Some(waited) = reply.and_then(|v| v["waited_ms"].as_u64()) {
                self.metric("wait_frame_round", self.round.load(std::sync::atomic::Ordering::Relaxed).into());
                self.metric("wait_budget_ms", budget);
                self.metric("waited_ms", waited);
                self.metric("wait_frame_total_ms", elapsed);
            }
        }
        if let Err(error) = &result {
            // Both dimensions are fixed vocabulary. Never log titles, text or raw errors.
            let cause = if error.contains("E_AMBIGUOUS_WINDOW") { "ambiguous" }
                else if error.contains("E_TAB_NOT_FOUND") { "missing_tab" }
                else if error.contains("E_TAB_SCAN") { "incomplete_scan" }
                else if super::can_launch_after_focus_error(error) { "missing_window" }
                else if error.contains("E_TARGET_MISMATCH") { "mismatch" }
                else if error.contains("E_DRIVER_TIMEOUT") { "timeout" }
                else if error.contains("E_WRITE_UNCERTAIN") || error.contains("AX_PENDING") || error.contains("type_unverified") { "write_uncertain" }
                else if error.contains("E_NOT_FRONTMOST") || error.contains("target_not_frontmost") { "not_frontmost" }
                else if error.contains("E_OPEN_UNCONFIRMED") { "open_unconfirmed" }
                else if error.contains("E_FOCUS_REQUIRED") || error.contains("activate_rejected_isolation") { "focus_required" }
                else if error.contains("E_ON_MAIN_DISPLAY") { "main_display" }
                else if error.contains("E_APP_BUSY") { "app_busy" }
                else if error.contains("E_TASK_PAUSED") { "task_paused" }
                else if error.contains("E_GEOMETRY_CHANGED") { "geometry_changed" }
                else if error.contains("ax_press_failed") { "ax_press_failed" }
                else if super::is_fatal_interrupt(error) { "interrupted" }
                else if error.contains("E_REOBSERVE") { "stale" }
                else { "other" };
            self.metric(&format!("error_{phase}_{cause}"), elapsed);
            if let Ok(mut journal) = self.journal.lock() {
                journal.push(format!("{phase} failed ({cause})"));
            }
        }
        let phase = match (phase,reply.and_then(|v|v.get("capture")).and_then(|v|v.as_str())) {
            (_,_) if result.is_err() => "driver_error",
            ("frame",Some("stream"|"stream_change"|"stream_timeout")) => "frame_stream",
            ("frame",Some("stream_after_fallback")) => "frame_stream_after_fallback",
            ("frame",Some("screencapture_window"|"screencapture_display")) => "frame_fallback",
            _ => phase,
        };
        if let Ok(mut metrics) = self.timings.lock() {
            let slot = metrics.entry(phase.into()).or_default();
            if slot.len() < 64 { slot.push(elapsed); }
        }
        let reply = result?;
        if typing && (reply["verified"] == false || (guarded && reply["verified"] != true)) {
            return Err("E_WRITE_UNCERTAIN".into());
        }
        if count && (!fill || reply["verified"] == true) {
            let round = self.round.load(std::sync::atomic::Ordering::Relaxed);
            let verified = (typing || fill) && reply["verified"] == true;
            if self.first.set(ack.duration_since(self.started).as_millis() as u64).is_ok() {
                self.metric("first_dispatch",begin.duration_since(self.started).as_millis() as u64);
            }
            if let Ok(mut last) = self.last_ack.lock() {
                if let Some((previous,r,_)) = *last {
                    self.metric(if r == round {"gap_same_round"} else {"gap_next_round"},
                        begin.saturating_duration_since(previous).as_millis() as u64);
                }
                *last = Some((ack,round,verified));
            }
            self.metric("action_ack",ack.duration_since(self.started).as_millis() as u64);
        }
        Ok(reply)
    }
    fn progress(&self, text:String, step:u32, total:u32) {
        self.inner.progress(text, step, total);
    }
}
