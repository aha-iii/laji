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
type Key = (String, String, String, String, Option<Vec<laji_core::ports::model::DesktopReasoning>>);
type History = HashMap<Key, VecDeque<Option<u64>>>;
fn history() -> &'static Mutex<History> {
    static HISTORY: OnceLock<Mutex<History>> = OnceLock::new();
    HISTORY.get_or_init(Default::default)
}
fn key(p: &ModelConfig) -> Key {
    (p.profile.clone(), p.provider.clone(), p.base_url.clone(), p.model_id.clone(), p.adapter.desktop_reasoning.clone())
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
    inner: &'a dyn super::DesktopActionSink,
    approval_deadline: Instant,
    started: Instant,
    first: OnceLock<u64>,
    timings: Mutex<BTreeMap<String, Vec<u64>>>,
}

impl<'a> MeasuredSink<'a> {
    pub(super) fn new(inner:&'a dyn super::DesktopActionSink, budget_secs:u64) -> Self {
        let approval_deadline = Instant::now() + std::time::Duration::from_secs(budget_secs);
        Self { inner, approval_deadline, started:Instant::now(), first:OnceLock::new(), timings:Mutex::default() }
    }
    pub(super) fn timings(&self) -> BTreeMap<String,Vec<u64>> {
        self.timings.lock().map(|mut map|std::mem::take(&mut *map)).unwrap_or_default()
    }
    pub(super) fn first_ack(&self) -> Option<u64> { self.first.get().copied() }
}

#[async_trait::async_trait]
impl super::DesktopActionSink for MeasuredSink<'_> {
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
            _ => "other",
        };
        let begin = Instant::now();
        let result = self.inner.exec(request).await;
        let reply = result.as_ref().ok();
        let elapsed = begin.elapsed().as_millis() as u64;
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
            let _ = self.first.set(self.started.elapsed().as_millis() as u64);
        }
        Ok(reply)
    }
    fn progress(&self, text:String, step:u32, total:u32) {
        self.inner.progress(text, step, total);
    }
}
