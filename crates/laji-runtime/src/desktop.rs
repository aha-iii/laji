//! Desktop observation and streamed action execution with isolated model context.
use std::sync::Arc;
use std::time::Duration;
use futures::StreamExt;
use laji_core::{ChatMessage, ContentPart, ImageSource, MediaLimits, ModelChunk, ModelClient, ModelConfig};
use laji_core::ports::checkpoint::{DesktopActionSink, DesktopObserver};
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};

type UsageSender = mpsc::UnboundedSender<(ModelConfig, laji_core::TokenUsage)>;

mod routing;
mod session;
mod resolver;
use resolver::can_launch_after_focus_error;
pub(crate) mod entry;
mod dispatch;
mod pipeline;
mod motor;
mod perception;
mod scheduler;
mod calibration;
mod decision;
mod planner;
mod visual_history;
mod regions;
mod recovery;
mod protocol;
use protocol::{parse_stream_action,StreamAction};
mod verification;
mod policy;
use policy::load_desktop_run_config;
mod evidence;
mod controls;
mod completion;
#[cfg(test)]
mod session_tests;
use laji_core::ports::checkpoint::{DesktopOutcome, DesktopStatus};

/// 桌面截图滑动窗口上限：即使在当前任务内，也只保留最近 2 张桌面截图，
/// 避免十几张原图堆积导致 token 暴涨与单轮延迟恶化。
const MAX_LIVE_DESKTOP_SCREENSHOTS: usize = 2;

// Operate only on a request copy. Keep user instructions, tool pairings,
// reasoning signatures, and the most recent desktop frames intact.
pub(crate) fn compact_old_results(messages: &mut [ChatMessage], prompt: &str) -> usize {
    use laji_core::Role;
    let mut removed = 0;

    // Keep per-round telemetry in run events, not in every follow-up prompt.
    // Only touch results paired with this built-in in the model request copy.
    let mut ids = std::collections::HashSet::new();
    for message in messages.iter_mut() {
        if message.role == Role::Assistant {
            ids.clear();
            for call in message.tool_calls.iter().flatten() {
                if matches!(call.name.as_str(), "builtin:computer_use" | "builtin__computer_use") {
                    ids.insert(call.id.clone());
                }
            }
        } else if message.role == Role::Tool
            && message.tool_call_id.as_ref().is_some_and(|id| ids.remove(id))
            && (message.content.contains("\"samples\"") || message.content.contains("\"driver_ms\""))
        {
            let Ok(Value::Object(mut result)) = serde_json::from_str(&message.content) else { continue };
            if result.contains_key("desktop_status") {
                result.remove("driver_ms");
                result.remove("samples");
                let compact = Value::Object(result).to_string();
                removed += message.content.len().saturating_sub(compact.len());
                message.content = compact;
            }
        }
    }

    // 1. 始终对所有历史与当前任务内的桌面截图做滑动窗口清理（只留最近 2 张）。
    let mut desktop_media_indices: Vec<usize> = Vec::new();
    let mut after_screenshot = false;
    for (idx, message) in messages.iter().enumerate() {
        if after_screenshot
            && message.role == Role::User
            && message.content == "(Images attached from tool results)"
            && !message.parts.is_empty()
        {
            desktop_media_indices.push(idx);
        }
        after_screenshot = message.role == Role::Tool && message.content.starts_with("窗口截图 ");
    }

    let prompt = prompt.trim();
    let lower = prompt.to_ascii_lowercase().replace(['-', ' '], "_");
    let explicit_desktop = [
        "使用computer_use",
        "使用_computer_use",
        "用内置_computer_use",
        "使用内置_computer_use",
        "用computer_use",
        "use_computer_use",
        "使用系统内置的_computer_use",
        "使用系统自带的电脑操作",
        "使用_pet_hands",
        "use_pet_hands",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix));

    let current_start = messages
        .iter()
        .rposition(|m| m.role == Role::User && m.content.contains(prompt));

    let keep_from = desktop_media_indices
        .len()
        .saturating_sub(MAX_LIVE_DESKTOP_SCREENSHOTS);
    for (pos, &idx) in desktop_media_indices.iter().enumerate() {
        // 显式桌面任务：上一轮任务之前的所有旧截图全部清理；
        // 当前任务内及任意会话：超出最近 2 张的旧桌面截图也全部清理。
        let before_current_task = explicit_desktop && current_start.is_some_and(|s| idx < s);
        if pos < keep_from || before_current_task {
            let message = &mut messages[idx];
            for part in &message.parts {
                if let ContentPart::Image {
                    source: ImageSource::InlineBase64 { data },
                    ..
                } = part
                {
                    removed += data.len();
                }
            }
            message.parts.clear();
            message.content =
                "(Previous desktop screenshot omitted. Re-observe the current window.)".into();
        }
    }

    // 2. 显式桌面任务：压缩上一轮之前的超长 tool 输出文本。
    if !explicit_desktop {
        return removed;
    }
    let Some(start) = current_start else {
        return removed;
    };
    for message in &mut messages[..start] {
        if message.role == Role::Tool && message.content.len() > 2048 {
            let head = message.content.chars().take(320).collect::<String>();
            let tail = message.content.chars().rev().take(120).collect::<Vec<_>>();
            let next = format!(
                "{head}\n[Older tool output shortened. Re-observe the app before acting.]\n{}",
                tail.into_iter().rev().collect::<String>()
            );
            removed += message.content.len().saturating_sub(next.len());
            message.content = next;
        }
    }
    removed
}

struct Observer {
    // One writer per run. Drop the old checkpoint on cancellation or partial work.
    session: tokio::sync::Mutex<Option<session::Checkpoint>>,
    client: Arc<dyn ModelClient>,
    config: ModelConfig,
    grounder: Option<ModelConfig>,
    planner: ModelConfig,
    review: Option<ModelConfig>,
    candidates: Vec<ModelConfig>,
    limits: MediaLimits,
    usage: Option<UsageSender>,
}

#[cfg(test)]
fn session_observer(
    client: Arc<dyn ModelClient>, profiles: &[ModelConfig], primary: &ModelConfig,
    limits: MediaLimits, usage: Option<UsageSender>,
) -> Option<Arc<dyn DesktopObserver>> {
    session_observer_with_history(&[], client, profiles, primary, limits, usage)
}

pub(crate) fn session_observer_with_history(
    history: &[ChatMessage],
    client: Arc<dyn ModelClient>, profiles: &[ModelConfig], primary: &ModelConfig,
    limits: MediaLimits, usage: Option<UsageSender>,
) -> Option<Arc<dyn DesktopObserver>> {
    #[cfg(not(test))]
    let cu_models = policy::load_cu_models();
    #[cfg(test)]
    let cu_models = policy::CuModelsConfig::default();
    let planner = cu_models
        .planner
        .as_ref()
        .or_else(|| dispatch::fast_profile(profiles, primary))
        .unwrap_or(primary);
    let judge = cu_models
        .decide
        .as_ref()
        .or_else(|| profiles.iter().find(|p| p.profile == "desktop-decide" && p.supports_vision))
        .or_else(|| dispatch::fastest_sibling(profiles, planner));
    tracing::debug!(planner = %planner.profile, judge = %judge.unwrap_or(planner).profile,
        "desktop model selection");
    let mut service = observer(client, judge, planner, limits, usage)?;
    Arc::get_mut(&mut service)?.grounder = cu_models
        .ground
        .as_ref()
        .or_else(|| profiles.iter().find(|p| p.profile == "desktop-ground" && p.supports_vision))
        .cloned().map(decision::quick_config);
    Arc::get_mut(&mut service)?.review = recovery::profile(planner, primary).map(|mut cfg| {
        cfg.adapter.desktop_request = true;
        cfg
    });
    if planner.profile == primary.profile && !evidence::eligible(primary) {
        Arc::get_mut(&mut service)?.candidates = profiles.iter()
            .filter(|p|dispatch::sibling(p,primary)).cloned().collect();
    }
    *Arc::get_mut(&mut service)?.session.get_mut() = session::Checkpoint::from_history(history);
    Some(service)
}

fn observer(
    client: Arc<dyn ModelClient>, configured: Option<&ModelConfig>,
    primary: &ModelConfig, limits: MediaLimits, usage: Option<UsageSender>,
) -> Option<Arc<Observer>> {
    if !primary.supports_vision { return None; }
    let mut config = configured.unwrap_or(primary).clone();
    if !config.supports_vision || limits.max_images == 0 { return None; }
    config.adapter.desktop_request = true;
    config.require_tool_call = false;
    config.supports_tools = false;
    config.supports_reasoning = false;
    config.reasoning_budget_tokens = 0;
    config.adapter.disable_thinking = true;
    config.max_output_tokens = if evidence::eligible(&config) { 64 } else { 2048 };
    config.temperature = Some(0.0);
    Some(Arc::new(Observer { session: Default::default(), client, config, grounder:None, candidates: Vec::new(), planner: primary.clone(), review: recovery::profile(primary, primary), limits, usage }))
}

#[derive(Debug, Clone, Default)]
struct FrameGeometry {
    app: String,
    window: Option<i64>,
    pid: Option<i64>,
    origin_x: f64,
    origin_y: f64,
    logical_w: f64,
    logical_h: f64,
    revision: Option<i64>,
    window_title: String,
    frontmost: bool,
}

impl FrameGeometry {
    fn from_value(v: &Value) -> Self {
        Self {
            app: v.get("app").and_then(Value::as_str).unwrap_or("").to_string(),
            window: v.get("window").and_then(Value::as_i64),
            pid: v.get("pid").and_then(Value::as_i64),
            origin_x: v.get("origin_x").and_then(Value::as_f64).unwrap_or(0.0),
            origin_y: v.get("origin_y").and_then(Value::as_f64).unwrap_or(0.0),
            logical_w: v.get("logical_w").and_then(Value::as_f64).unwrap_or(0.0),
            logical_h: v.get("logical_h").and_then(Value::as_f64).unwrap_or(0.0),
            revision: v.get("frame_revision").and_then(Value::as_i64),
            window_title: v.get("window_title").and_then(Value::as_str).unwrap_or("").to_string(),
            frontmost: v.get("frontmost").and_then(Value::as_bool).unwrap_or(false),
        }
    }

    fn bind_revision(&self, mut request: Value) -> Value {
        if let Some(revision) = self.revision {
            request["frame_revision"] = json!(revision);
        }
        request
    }

    fn bind_write(&self, mut request: Value) -> Value {
        if let (Some(window), Some(pid)) = (self.window, self.pid) {
            if window > 0 && pid > 0 {
                // Swift's "window" is an AX index, Windows uses an HWND.
                let field = if cfg!(windows) { "window" } else { "frame_window" };
                request[field] = json!(window);
                request["frame_pid"] = json!(pid);
                request["frame_bounds"] = json!([self.origin_x, self.origin_y, self.logical_w, self.logical_h]);
            }
        }
        self.bind_revision(request)
    }

    fn map_norm(&self, nx: f64, ny: f64) -> (f64, f64) {
        let x = self.origin_x + (nx / 1000.0) * self.logical_w;
        let y = self.origin_y + (ny / 1000.0) * self.logical_h;
        let last_x = self.origin_x + (self.logical_w - 1.0).max(0.0);
        let last_y = self.origin_y + (self.logical_h - 1.0).max(0.0);
        (x.round().min(last_x), y.round().min(last_y))
    }
}

fn is_fatal_interrupt(err: &str) -> bool {
    err.contains("E_TARGET_MISMATCH") || err.contains("E_AMBIGUOUS_WINDOW") || err.contains("E_SOURCE_CHANGED") || err.contains("E_DRIVER_TIMEOUT")
        || err.contains("E_USER_STOPPED")
        || err.contains("E_TASK_PAUSED")
        || err.contains("E_USER_PAUSED")
        || err.contains("user_took_over")
        || err.contains("E_INTERRUPTED")
        || err.contains("E_TASK_STOPPED")
        || err.contains("E_HUMAN_TAKEOVER")
}

/// 视觉规划建流上限：必须覆盖模型客户端的建流重试（6 次、退避合计约 25–30 秒），
/// 否则 15 秒的外层超时会在重试途中把请求截断。
const PLAN_STREAM_TIMEOUT: Duration = Duration::from_secs(45);

#[async_trait::async_trait]
impl DesktopObserver for Observer {
    async fn observe(&self, condition: &str, mut frames: watch::Receiver<Option<(u64,String)>>) -> Result<String,String> {
        let task = async {
            let mut remaining = self.limits.max_total_image_bytes;
            let mut last = None;
            // First inference overlaps capture. Coalesce updates, never replay a backlog.
            for _ in 0..self.limits.max_images.min(2) {
                if frames.changed().await.is_err() { break }
                let Some((seq, jpeg)) = frames.borrow_and_update().clone() else { continue };
                let size = jpeg.len().div_ceil(4)*3;
                if size > self.limits.max_bytes_per_image || size > remaining {
                    return Err("预览帧超过媒体预算".to_string());
                }
                remaining -= size;
                let result = self.classify(condition, jpeg, &mut evidence::Record::default(), 0).await?;
                last = Some((seq,result));

            }
            let (seq, result) = last.ok_or_else(|| "未收到可判读的窗口画面".to_string())?;
            // Drain only the revision, never classify old frames as the latest state.
            while frames.changed().await.is_ok() {}
            if frames.borrow().as_ref().is_some_and(|v| v.0 != seq) {
                return Ok("UNKNOWN，判读后画面再次变化".into());
            }
            Ok(format!("第 {seq} 帧判定 {result}"))
        };
        tokio::time::timeout(Duration::from_secs(6),task).await.map_err(|_| "视觉判断超时".to_owned())?
    }

    async fn run_task(
        &self,
        goal: &str,
        app: Option<&str>,
        max_steps: u32,
        sink: &dyn DesktopActionSink,
    ) -> Result<DesktopOutcome, String> {
        // Delegate to the pluggable external CU backend (default `auto` -> `flick_mcp`
        // when the bundled `flick` binary is present) unless explicitly set to `builtin`.
        // Skip implicit delegation during unit tests that drive mock sinks directly.
        #[cfg(any(windows, target_os = "macos"))]
        if !cfg!(test) || std::env::var_os("LAJI_CU_BACKEND").is_some() {
            let explicit_pref = std::env::var("LAJI_CU_BACKEND").ok();
            let registry = laji_tools::computer_use::backend::BackendRegistry::with_builtins(None);
            if let Some(backend) = registry.select(explicit_pref.as_deref()) {
                if backend.id() != "builtin" {
                    let delegated_goal = match app.map(str::trim).filter(|a| !a.is_empty()) {
                        Some(a) if !goal.to_ascii_lowercase().contains(&a.to_ascii_lowercase()) => {
                            format!("在 {a} 中：{goal}")
                        }
                        _ => goal.to_owned(),
                    };
                    tracing::info!(backend = backend.id(), "delegating computer_use task to external backend");
                    let outcome = backend.run_task(&delegated_goal).await?;
                    let summary = outcome.summary.trim().to_owned();
                    let status = if summary.starts_with("Completed:") || (!outcome.is_error && !summary.starts_with("NeedsInput:")) {
                        DesktopStatus::Completed
                    } else if summary.starts_with("NeedsInput:") || summary.contains("Local review required") {
                        DesktopStatus::NeedsInput
                    } else if summary.starts_with("Paused") {
                        DesktopStatus::Paused
                    } else if summary.starts_with("Stopped") {
                        DesktopStatus::Stopped
                    } else {
                        DesktopStatus::Blocked
                    };
                    return Ok(DesktopOutcome::new(status, summary));
                }
            }
        }
        let mut checkpoint = self.session.try_lock().map_err(|_| "E_DESKTOP_BUSY".to_owned())?;
        let mut task_state = match session::DesktopSession::begin(goal, app, sink, checkpoint.take()) {
            Ok(state) => state,
            Err(e) if e == "E_NO_DESKTOP_SESSION" => return Ok(DesktopOutcome::new(
                DesktopStatus::Blocked, "没有可核实的桌面会话。请根据已知目标重新定位，先检查进度，勿重复写入。")),
            Err(_) => return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput, "桌面目标冲突或无效，未执行操作。")),
        };
        let config = load_desktop_run_config(max_steps);
        let mut measured = evidence::MeasuredSink::new(sink,config.timeout_secs);
        measured.bind_source = cfg!(any(windows, target_os="macos")) && completion::Visits::new(goal).reads_editor(goal);
        let calibrate = config.calibrate && !self.candidates.is_empty();
        let output = {
            let task = self.drive(&mut task_state, config, &measured);
            tokio::pin!(task);
            tokio::select! {
                biased;
                result = &mut task => result,
                _ = self.measure(), if calibrate => task.await,
            }
        };
        let mut result = match output {
            Err(e) if e.contains("E_TARGET_MISMATCH") => {
                measured.mark("target_mismatch");
                DesktopOutcome::new(DesktopStatus::NeedsInput,"无法核实指定的应用、窗口或页面，已停止。请确认目标窗口和页面。")
            }
            Err(e) if e.contains("E_AMBIGUOUS_WINDOW") => {
                measured.mark("ambiguous_window");
                DesktopOutcome::new(DesktopStatus::NeedsInput,"找到多个同名应用实例，无法确认目标。请明确指定目标进程。")
            }
            Err(e) if e.contains("E_SOURCE_CHANGED") => {
                task_state.record.facts.clear();
                DesktopOutcome::new(DesktopStatus::NeedsInput,"来源文稿已变化或无法复核，已停止。请重新加载并核对。")
            }
            other => other.unwrap_or_else(DesktopOutcome::interrupted),
        };
        result.first_action_ack_ms = measured.first_ack();
        result.driver_ms = measured.timings();
        *checkpoint = task_state.finish(&mut result, &measured);
        result.extracted = task_state.record.facts;
        result.samples = task_state.record.samples;
        Ok(result)
    }
}

impl Observer {
    async fn drive(
        &self,
        session: &mut session::DesktopSession<'_>,
        run_cfg: policy::DesktopRunConfig,
        sink: &evidence::MeasuredSink<'_>,
    ) -> Result<DesktopOutcome, String> {
        let goal = session.goal;
        let record = &mut session.record;
        let history = &mut session.history;
        let verifier = &mut session.verifier;
        let strategy = &mut session.recovery;
        let target = &session.target;
        let page_scope = target.page_scope;
        if !run_cfg.enabled {
            return Ok(DesktopOutcome::new(
                DesktopStatus::Blocked,
                "Computer Use 已在设置中关闭。",
            ));
        }
        let max_rounds = run_cfg.max_rounds;
        let started = std::time::Instant::now();
        let mut run_deadline = started + Duration::from_secs(run_cfg.timeout_secs);
        let mut finish_grace_granted = false;
        let mut visuals = visual_history::History::default();
        let mut last_round_wrote_text = false;
        let mut active_app = target.app.clone();
        let mut total_actions: u32 = 0;
        let mut prev_acted = match target.activate(sink, history, max_rounds).await? {
            resolver::Activation::Ready(opened) => opened,
            resolver::Activation::Blocked(outcome) => return Ok(outcome),
        };
        let mut prev_navigated = false;
        let mut wait_for_change = None;
        let mut expected_label: Option<String> = None;
        let mut stage = planner::Stage::Locate;
        let mut locate_next: Option<(FrameGeometry,String)> = None;
        let mut ground_attempted = false;
        let mut checked_once = false;

        let mut fast_cfg = dispatch::planner_config(&self.planner);
        let mut promoted = false;
        let mut promotion_closed = false;
        let mut recoveries = 0;
        let mut slow_start_retried = false;
        let mut fact_replanned = false;
        // Keep only the interrupted batch in memory, never serialize typed values.
        let mut last_batch = Vec::new();
        let mut visits = completion::Visits::new(goal);
        let mut clicks = controls::ClickLimits::default();
        let mut awaiting_increment = false;
        let mut local_navigation = false;
        let mut first_pending = false;
        let mut handoff: Option<controls::Handoff> = None;
        let mut requirements = completion::Requirements::new(goal);
        let mut previous_document = None;
        let mut created_document = None;
        let mut rejected_completion = None;
        let mut premature = false;
        let mut stalled: Option<(FrameGeometry, String, StreamAction)> = None;
        let mut recovering = false;


        let mut scene_restarts: u32 = 0;
        let mut browser_write_rechecked = false;
        let mut browser_field_rechecked = false;
        let mut no_progress_rounds: u32 = 0;
        let mut recent_trail: Vec<String> = Vec::new();
        let format_trail = |trail: &[String]| -> String {
            if trail.is_empty() {
                String::new()
            } else {
                format!("（最近动作：{}）", trail.join(" → "))
            }
        };

        'rounds: for round in 1..=max_rounds {
            sink.begin_round(round);
            if round > 1 && std::time::Instant::now() >= run_deadline {
                if last_round_wrote_text && !finish_grace_granted {
                    finish_grace_granted = true;
                    run_deadline = std::time::Instant::now() + Duration::from_secs(18);
                } else {
                    return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
                        format!("已到时间上限（{}s），尝试了 {total_actions} 个动作，未确认目标达成。{}", run_cfg.timeout_secs, format_trail(&recent_trail))));
                }
            }
            let capture = std::time::Instant::now();
            // Repeated invalidation usually means a popover or navigation is
            // animating. Coalesce frames locally before restarting inference.
            let settling = scene_restarts >= 2;
            let wait = wait_for_change.take().or(settling.then_some(240));
            let intermediate = clicks.intermediate_step() && !awaiting_increment
                && !settling && !prev_navigated && !recovering;
            let frame_result = perception::acquire(sink, active_app.as_deref(), prev_acted || settling,
                prev_navigated, wait, requirements.create_document && !requirements.requested_document,
                regions::request(if prev_acted { &last_batch } else { &[] },
                    !intermediate && self.limits.max_images >= 2 && fast_cfg.max_images_per_request != 1), run_deadline).await;
            let mut frame_data = match frame_result {
                Ok(d) => d,
                Err(e) if is_fatal_interrupt(&e) => return Err(e),
                Err(e) if e.contains("E_APPROVAL_TIMEOUT") => return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,e)),
                Err(e) => {
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                        format!("无法采集 {} 的窗口画面（{e}）。已尝试 {total_actions} 个动作。", active_app.as_deref().unwrap_or("前台应用"))));
                }
            };
            if let Some(label) = expected_label.take() {
                frame_data = perception::until_label(sink,frame_data,&label,run_deadline).await?;
                history.push(if controls::has_unique(&frame_data,&label) {
                    "Expected control appeared. Verify identity on the fresh frame.".into()
                } else { "Control not established. Inspect current UI and avoid replay.".into() });
            }
            if prev_acted && frame_data["loading"] == true {
                frame_data = perception::settle_loading(sink,frame_data,run_deadline).await?;
            }
            let jpeg = frame_data
                .get("jpeg")
                .and_then(Value::as_str)
                .ok_or_else(|| "窗口帧缺失".to_string())?
                .to_string();
            if jpeg.is_empty() || jpeg.len().saturating_mul(3) / 4 > self.limits.max_bytes_per_image.min(self.limits.max_total_image_bytes) {
                return Ok(DesktopOutcome::new(DesktopStatus::Blocked, "窗口帧为空或超过图片限制。"));
            }
            tracing::info!(round, source = frame_data["capture"].as_str().unwrap_or("unknown"),
                wait_ms = frame_data["waited_ms"].as_u64(), stable_ms = frame_data["frame_timing"]["stable_ms"].as_u64(),
                overview_reused = frame_data["overview_reused"].as_bool(),
                changed_cells = frame_data["changed_cells"].as_i64(),
                frame_seq = frame_data["frame_timing"]["seq"].as_u64(), capture_ms = capture.elapsed().as_millis() as u64,
                elapsed_ms = started.elapsed().as_millis() as u64, "desktop frame ready");
            if round == 1 {
                sink.progress(format!("已拿到首帧（{} ms），开始规划", capture.elapsed().as_millis()), 1, max_rounds);
            }
            let geom = FrameGeometry::from_value(&frame_data);
            target.validate(&geom)?;
            if round == 1 {
                if let Some(previous) = &session.previous {
                    history.push(previous.confirm(&geom)?);
                    sink.mark("session_revalidated");
                }
                if completion::is_browser(&geom.app) && scene_restarts == 0 {
                    if let Some(url) = extract_goal_url(goal) {
                        let title_lower = geom.window_title.to_ascii_lowercase();
                        let host = url
                            .split("://")
                            .nth(1)
                            .and_then(|r| r.split('/').next())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let host_token = host.split('.').next().unwrap_or("");
                        if !host.is_empty() && !title_lower.contains(&host) && (host_token.len() < 4 || !title_lower.contains(host_token)) {
                            history.push(format!(
                                "Goal specifies URL `{url}`. Emit `NAVIGATE {url}` immediately as your first action unless the target page is already visible."
                            ));
                        }
                    }
                }
            }
            if scene_restarts >= 5 {
                return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                    "窗口连续变化，五次规划均已失效。已保留此前进度，未执行过期动作。"));
            }
            let mut watch = scheduler::Watch::new(&frame_data, &geom);
            // Browsers constantly emit micro-repaints (blinking cursor, hover, spinners).
            // Skip push-event hair-trigger preemption on browsers and rely on the 650ms
            // watchdog probe so fast WS plans (~280–400ms) aren't cancelled mid-flight.
            if !completion::is_browser(&geom.app) {
                watch.subscribe(sink);
            }
            let dynamic = scene_restarts >= 2 && geom.frontmost && !geom.window_title.is_empty();
            if dynamic { watch.dynamic(&geom.window_title); }
            if let Some((pid, window)) = previous_document {
                if !geom.frontmost || geom.pid != pid || geom.window == window || geom.window.is_none()
                    || frame_data["document_structure"]["characters"] != 0
                {
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                        "新建后无法确认独立的空白文稿，已保护原文档，未输入。"));
                }
                previous_document = None;
                created_document = Some((geom.pid, geom.window));
                #[cfg(target_os="macos")]
                if (goal.contains("纯文本") || goal.to_ascii_lowercase().contains("plain text"))
                    && !["不要纯文本","不要转","不要转换","不使用纯文本"].iter().any(|s| goal.contains(s))
                    && geom.revision.is_some() && geom.pid.is_some()
                {
                    let command = geom.bind_write(json!({"op":"write","action":"plain_text","pid":geom.pid}));
                    match sink.exec(command).await {
                        Ok(reply) if reply["verified"] == true => {
                            total_actions += 1;
                            prev_acted = true;
                            history.push("Plain text format verified. Do not toggle the format again.".into());
                            continue;
                        }
                        Err(err) if is_fatal_interrupt(&err) => return Err(err),
                        _ => return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                            "新文稿的纯文本格式未能确认，已在写入和保存前停止。")),
                    }
                }
            }
            if created_document.is_some_and(|(pid, window)| geom.pid == pid && geom.window != window) {
                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                    "已离开新建文稿，未继续在其他文稿内操作。"));
            }
            requirements.editor_frame(&geom,&frame_data);
            if sink.source_missing() && completion::is_editor(&geom.app) && geom.frontmost {
                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                    "无法绑定来源文稿，已停止跨应用填写。请确认原文档内容可读。"));
            }
            if geom.frontmost {
                let before = visits.pending();
                visits.observe(&geom.app);
                if before != visits.pending() { sink.mark("visit_observed"); }
            }
            let reading_source = geom.frontmost && completion::is_editor(&geom.app)
                && frame_data["document_structure"]["characters"].as_u64().unwrap_or(0) > 0
                && frame_data["supports_editor_probe"] == true && visits.pending().is_some();
            if let Some(destination) = visits.pending().filter(|_| reading_source) {
                watch.read_editor(destination);
            }
            requirements.observe(&geom);
            if frame_data["new_document_requested"] == true {
                requirements.requested_document = true;
                history.push("New Document was invoked once during recovery. Verify the blank document, then type. Do not create a second document.".into());
            }
            let ui = frame_data["ui_summary"].as_str().unwrap_or_default();
            clicks.observe(goal,ui);
            if clicks.has_counter() && round == 1 { sink.mark("counter_bound"); }
            if clicks.waiting_for_increment(&geom,ui) {
                if awaiting_increment || round == max_rounds {
                    sink.mark("counter_unconfirmed");
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                        "未能核实计数恰好前进一项，已停止，未重复点击。"));
                }
                // Never give an unconfirmed step back to the planner to replay.
                awaiting_increment = true;
                prev_acted = true;
                wait_for_change = Some(350);
                continue;
            }
            if first_pending {
                if clicks.local_position(ui).is_none() {
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,"首次前进后无法核实当前位置，已停止。"));
                }
                first_pending = false;
                sink.mark("first_position_verified");
            }
            awaiting_increment = false;
            let pending_count = clicks.pending_count(ui);
            if pending_count.is_some() { verifier.pending = None; }
            if stalled.as_ref().is_some_and(|(g,s,_)| !g.same_window(&geom)
                || g.window_title != geom.window_title || s != ui) { stalled = None; }
            if matches!(stage,planner::Stage::SwitchWindow) && !record.facts.is_empty() {
                stage = planner::Stage::Fill;
            }
            // Pin the app actually opened by a URL once the OS resolves it.
            if active_app.is_none() && prev_navigated && geom.frontmost && geom.pid.is_some_and(|p|p>0)
                && matches!(geom.app.to_ascii_lowercase().as_str(), "chrome" | "google chrome" | "safari" | "msedge" | "microsoft edge" | "firefox" | "谷歌浏览器") {
                active_app = Some(geom.app.clone());
            }
            match verifier.progress.observe(&geom, &frame_data, run_cfg.stuck_click_limit) {
                verification::Signal::Stuck => return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                    format!("多次点击后窗口和控件仍未变化，已停止重复操作。{}", format_trail(&recent_trail)))),
                verification::Signal::TryAnother => {
                    if let Some(action) = last_batch.iter().rev().find(|a: &&StreamAction| a.is_click_only()) {
                        stalled = Some((geom.clone(), ui.to_owned(), action.clone()));
                    }
                    strategy.request("Repeated action did not change the observed window.");
                    history.push("Repeated action had no visible effect on the window. Do not repeat it: if you clicked a text input to focus it, it may already be focused — send TYPE <text> instead of clicking again; otherwise use a different control, navigation path, or ASK_USER.".into());
                }
                verification::Signal::UnconfirmedClick => {
                    if let Some(action) = last_batch.iter().rev().find(|a| matches!(a,StreamAction::Click{..})) {
                        stalled = Some((geom.clone(),ui.to_owned(),action.clone()));
                    }
                    history.push("Click dispatched but pixels and controls stayed unchanged. Do not replay it or report success. Inspect focus or use an alternative control.".into());
                }
                verification::Signal::Continue => {}
            }
            match verifier.evaluate(self, goal, &geom, &frame_data, &mut watch, sink,
                record, history, round, max_rounds, run_deadline).await? {
                verification::Decision::Complete => return Ok(DesktopOutcome::new(DesktopStatus::Completed,
                    "已在操作后的窗口中核对目标状态。")),
                verification::Decision::Observe(wait) => {
                    prev_acted = wait.is_some();
                    wait_for_change = wait;
                    continue;
                }
                verification::Decision::Plan => {}
            }
            if round == 1 && std::time::Instant::now() < run_deadline {
                if let Some((action, count)) = dispatch::browser_action(goal, active_app.as_deref(), &geom)
                    .filter(|(_, count)| *count <= max_rounds)
                {
                    return self.direct_browser(action, count, &geom, sink, run_deadline, record).await;
                }
            }
            let mut ui_summary_owned = frame_data
                .get("ui_summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            if run_cfg.enable_cdp && completion::is_browser(&geom.app) && geom.pid.is_some() {
                let req = json!({
                    "op": "cdp",
                    "action": "read",
                    "pid": geom.pid,
                    "app": geom.app,
                });
                if let Ok(Ok(cdp_reply)) = tokio::time::timeout(
                    Duration::from_millis(1200),
                    sink.exec(req),
                )
                .await
                {
                    if cdp_reply["enabled"].as_bool() == Some(true) {
                        if let Some(dom) = cdp_reply["text"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            let clipped: String = dom.chars().take(4000).collect();
                            if !ui_summary_owned.is_empty() {
                                ui_summary_owned.push_str("\n\n");
                            }
                            ui_summary_owned.push_str("DOM controls (L1 CDP — prefer `CDP_CLICK <index>` / `CDP_TYPE <index>=<text>` over coordinates):\n");
                            ui_summary_owned.push_str(&clipped);
                            sink.mark("cdp_read_ok");
                        }
                    }
                }
            }
            let ui_summary = ui_summary_owned.as_str();

            let guarded = frame_data["supports_button_guard"] == true && frame_data["channel"] == "ax"
                && frame_data["loading"] != true && watch.allows(&StreamAction::Verify)
                && !recovering && !dynamic && visits.pending().is_none()
                && !requirements.protect_new_fields(&geom) && std::time::Instant::now() < run_deadline;
            if local_navigation && clicks.local_position(ui_summary).is_none() {
                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                    "当前计数无法独立核实，已停止，未重复点击。"));
            }
            if local_navigation && guarded && clicks.local_position(ui_summary) == Some(true) {
                sink.mark("local_navigation_verified");
                return Ok(DesktopOutcome::new(DesktopStatus::Completed,"已逐步核对计数，当前已到达指定位置。"));
            }
            if round == 1 && guarded {
                handoff = clicks.prepare_handoff(goal,&geom,ui_summary);
            }
            if round == 1 && page_scope.is_some() && goal.contains("直到第") && handoff.is_none() {
                sink.mark("scoped_review_refused");
                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                    "指定页面的检查步骤或控件未能唯一确认，未执行。"));
            }
            let mut continuation = None;
            let mut boundary = None;
            if let Some(h) = &handoff {
                use controls::Phase;
                if !guarded || !h.permits_window(&geom) ||
                    (h.phase != Phase::First && !h.proof(&clicks,ui_summary)) {
                    sink.mark("handoff_invalidated");
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                        "无法核实同一窗口的核对状态、计数或结束结果，已停止，未继续点击。"));
                }
                match h.phase {
                    phase if h.local_review && h.planned_button().is_some() => {
                        continuation = h.boundary_click(ui_summary, max_rounds - round);
                        if continuation.is_none() || active_app.as_ref()
                            .is_some_and(|app| !completion::same_app(app,&geom.app)) {
                            sink.mark("handoff_boundary_refused");
                            return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                "无法唯一定位检查按钮、目标应用不一致或剩余步数不足，已停止。"));
                        }
                        boundary = Some(phase);
                    }
                    Phase::First => {}
                    Phase::Count(_) if h.at_target() => {
                        if h.planned_button().is_none() { handoff = None; }
                    }
                    Phase::Count(n) => {
                        continuation = clicks.handoff_step(h,&geom,ui_summary,max_rounds-round);
                        if continuation.is_none() {
                            sink.mark("handoff_invalidated");
                            return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                "无法确认下一步按钮或剩余步数不足，已停止。"));
                        }
                        if n == 0 { sink.mark("handoff_verified"); }
                    }
                    Phase::FinalRead => {
                        if let Some(reason) = requirements.missing() {
                            return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,reason));
                        }
                        sink.mark("handoff_final_verified");
                        return Ok(DesktopOutcome::new(DesktopStatus::Completed,h.summary()));
                    }
                }
            }
            let next = if boundary.is_some() {
                continuation
            } else if round == 1 && guarded &&
                active_app.as_ref().is_none_or(|app|completion::same_app(app,&geom.app)) {
                let start = clicks.literal_start(goal,&geom,ui_summary,max_rounds);
                if start.is_none() && clicks.literal_target(goal,&geom).is_some() {
                    if clicks.local_position(ui_summary) == Some(true) {
                        sink.mark("navigation_already_at_target");
                        return Ok(DesktopOutcome::new(DesktopStatus::Completed,"已核实当前位置就是目标，未点击。"));
                    }
                    sink.mark("navigation_refused");
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                        "当前计数、按钮或剩余步数不能唯一满足要求，未点击。"));
                }
                start
            } else {
                continuation.or_else(|| clicks.advance(&geom,ui_summary))
            }.filter(|_|guarded && round < max_rounds);
            if local_navigation && next.is_none() {
                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                    "计数、窗口或按钮无法继续核验，已停止，未补点。"));
            }
            if let Some((label,action)) = next {
                if round==1 && boundary.is_none() {
                    local_navigation = true;
                    sink.mark("local_navigation_start");
                }
                let reveal = round == 1 && boundary.is_none() && clicks.can_reveal_counter(ui_summary);
                let message = if boundary.is_some() { format!("点击「{label}」，随后核实状态") }
                    else if reveal { "前进一次，核实首项位置".into() }
                    else { "已核对计数，继续前进".into() };
                sink.progress(message,round,max_rounds);
                match self.dispatch_guarded(&action,&mut active_app,&geom,sink,false,Some(&label)).await {
                    Ok(desc) => {
                        if let (Some(phase), Some(h)) = (boundary, handoff.as_mut()) {
                            h.phase = if phase == controls::Phase::First {
                                sink.mark("handoff_local_first");
                                sink.mark("handoff_armed");
                                controls::Phase::Count(0)
                            } else {
                                sink.mark("handoff_local_finish");
                                sink.mark("handoff_final_requested");
                                controls::Phase::FinalRead
                            };
                        } else {
                            sink.mark("local_advance");
                            if let Some(controls::Handoff { phase: controls::Phase::Count(n), .. }) = handoff.as_mut() {
                                *n += 1;
                            }
                        }
                        clicks.ack(goal,&geom,ui_summary,&action);
                        if reveal {
                            clicks.expect_first(&geom);
                            first_pending = true;
                            sink.mark("first_position_requested");
                        }
                        requirements.ack(&action,&geom);
                        total_actions += 1;
                        last_batch = vec![action];
                        verifier.progress.dispatched(&geom,&frame_data,&last_batch);
                        history.push(format!("R{round}: {desc}. Verify the resulting count before continuing."));
                        prev_acted = true;
                        prev_navigated = false;
                        // A missed increment gets a read-only retry, never another click.
                        wait_for_change = Some(if boundary.is_some() { 400 }
                            else if clicks.intermediate_step() { 80 } else { 150 });
                        continue;
                    }
                    Err(e) if is_fatal_interrupt(&e) => return Err(e),
                    Err(error) => {
                        // Only emit stable, allowlisted identifiers. Driver messages may contain UI data.
                        let (mark, reason) = if error.contains("CU_POINT_WINDOW") {
                            ("navigation_window_mismatch", "落点窗口与观察窗口不一致")
                        } else if error.contains("CU_POINT_OVERLAY") {
                            ("navigation_overlay_unverified", "浮层下的实际落点无法核实")
                        } else if error.contains("CU_POINT_OWNER") {
                            ("navigation_owner_mismatch", "落点不属于目标应用")
                        } else if error.contains("CU_BUTTON_HIT") {
                            ("navigation_hit_unverified", "无法读取落点控件")
                        } else if error.contains("CU_BUTTON_IDENTITY") {
                            ("navigation_button_changed", "落点按钮身份变化")
                        } else if error.contains("CU_FRAME_BOUNDS") {
                            ("navigation_frame_changed", "前台窗口或边界变化")
                        } else if error.contains("CU_FRAME_REVISION") {
                            ("navigation_revision_changed", "控制状态已变化")
                        } else if error.contains("E_REOBSERVE") {
                            ("navigation_reobserve", "需要重新观察目标")
                        } else {
                            ("navigation_unconfirmed", "无法确认连续操作的目标或回执")
                        };
                        sink.mark(mark);
                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                            format!("{reason}，已停止，未自动补点。")));
                    }
                }
            }
            let grounded = round == 1 && geom.frontmost && geom.pid.unwrap_or(0) > 0
                && geom.window.unwrap_or(0) > 0 && geom.revision.is_some()
                && geom.logical_w > 0.0 && geom.logical_h > 0.0
                && std::time::Instant::now() < run_deadline;
            if grounded && requirements.create_document && !requirements.requested_document
                && completion::is_editor(&geom.app) && frame_data["document_structure"]["characters"].is_u64()
                && max_rounds > 1
            {
                // Native TextEdit reported a focused document. Never let the
                // planner type into that pre-existing document on a New request.
                let new = StreamAction::Key("cmd+n".into());
                sink.progress("新建文稿，保留原文档".into(),round,max_rounds);
                if let Err(err) = self.execute_stream_action(&new, &mut active_app, &geom, sink).await {
                    if is_fatal_interrupt(&err) { return Err(err); }
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                        format!("新建文稿未获确认，未继续输入。{err}")));
                }
                previous_document = Some((geom.pid, geom.window));
                requirements.ack(&new, &geom);
                total_actions += 1;
                prev_acted = true;
                history.push("New requested once. Verify a different blank document before writing.".into());
                continue;
            }
            if grounded {
                if let Some(fields) = controls::literal_fields_for_window(goal,&geom.app) {
                    // Custom-drawn interfaces without any native fields still need visual planning.
                    if fields.iter().any(|(name,_)| !controls::missing(ui_summary,name)) {
                        return self.fill_fields(&fields, frame_data, &mut active_app, sink, run_deadline).await;
                    }
                }
            }
            let review = self.review.as_ref().and_then(|cfg| {
                strategy.take(round, run_deadline.saturating_duration_since(std::time::Instant::now()),
                    Duration::from_secs(run_cfg.reasoning_timeout_secs)).map(|reason| (cfg, reason))
            });
            // Calibration runs concurrently. Adopt a qualified sibling only
            // before a fresh plan, never in the middle of a stream or retry.
            if review.is_none() && !self.candidates.is_empty() && !promotion_closed
                && !recovering && !dynamic && !slow_start_retried && fast_cfg.max_output_tokens < 8192
            {
                if promoted && !evidence::eligible(&fast_cfg) {
                    fast_cfg = dispatch::planner_config(&self.planner);
                    promotion_closed = true;
                    recovering = true;
                    visuals = visual_history::History::default();
                    sink.mark("planner_restored");
                } else if !promoted && !evidence::eligible(&self.planner) {
                    if let Some(candidate) = dispatch::fastest_sibling(&self.candidates,&self.planner) {
                        fast_cfg = dispatch::planner_config(candidate);
                        promoted = true;
                        recovering = true;
                        visuals = visual_history::History::default();
                        sink.mark("planner_promoted");
                    }
                }
            }
            let (model, role) = match review {
                Some((cfg, reason)) => {
                    sink.progress("操作未取得进展，重新核对当前界面".into(), round, max_rounds);
                    tracing::info!(round, reason, "desktop strategy review");
                    (cfg, "review")
                }
                None => (&fast_cfg, "planner"),
            };
            let channel = frame_data["channel"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(if ui_summary.is_empty() { "vision" } else { "ax" });
            // Only attempt a blind labels-only round for short, single-clause
            // tasks (e.g. "打开详情") on non-realtime models. Multi-clause or
            // descriptive goals need the screenshot on round 1 to avoid wasting
            // ~1s on `plan_label_missing`.
            let multi_clause = goal.contains(['，', ',', '；', ';', '。', '\n', '：', ':'])
                || goal.chars().count() > 24;
            let is_realtime = matches!(model.provider.as_str(), "qwen_realtime" | "openrouter_realtime");
            let labels_only = !is_realtime && !multi_clause && grounded && max_rounds > 1 && review.is_none() && visits.pending().is_none()
                && controls::named_target(goal, ui_summary);
            let mut suggestion = None;
            if let Some((anchor,name)) = locate_next.take() {
                if !labels_only && !dynamic && review.is_none() && anchor.same_window(&geom)
                    && anchor.window_title == geom.window_title && anchor.app == geom.app
                    && controls::missing(ui_summary,&name) && frame_data["loading"] != true {
                    let locate = self.locate(&name,&jpeg,record,round,run_deadline);
                    let Some(result) = watch.until(sink,locate).await? else {
                        scene_restarts += 1;
                        prev_acted = false;
                        continue;
                    };
                    suggestion = result.filter(|&(x,y)| matches!(controls::resolve(StreamAction::Click{
                        x:x as f64,y:y as f64,kind:"click_at"},ui_summary),controls::Gate::Allow(_)));
                }
            }
            let jpeg = if labels_only { String::new() } else { jpeg };
            let mut messages = planner::context(goal,&geom,round,max_rounds,ui_summary,channel,record,history,jpeg,stage);
            // Never forward planner imagery across provider boundaries or to a labels-only prompt.
            let is_realtime = matches!(model.provider.as_str(), "qwen_realtime" | "openrouter_realtime");
            if review.is_none() && !labels_only && !is_realtime && model.max_images_per_request != 1
                && frame_data["observation"].as_u64().unwrap_or(0) > 0 {
                let detail = regions::attach(&mut messages[1], &frame_data, &self.limits);
                if !detail {
                    visuals.update(&mut messages[1],&geom,round,frame_data["changed"] == true,&self.limits);
                } else {
                    visuals = visual_history::History::default();
                }
                tracing::debug!(round,detail,changed_cells=?frame_data["changed_cells"].as_i64(),"desktop region");

            } else {
                visuals = visual_history::History::default();
            }
            if let Some((x,y)) = suggestion {
                messages[1].content.push_str(&format!("\nUnverified locator hint for the previously missing control: ({x},{y}) on the current full window. Check the visible identity and safety yourself. Never click an ambiguous match."));
            }
            if frame_data["loading"] == true {
                messages[1].content.push_str("\nA native progress indicator is visible. Verify actual readiness, do not replay prior actions.");
            }
            tracing::debug!(round, images=messages[1].parts.len(),
                native_events=frame_data["observation"].as_u64().unwrap_or(0)>0, "desktop visual context");
            messages[1].content.push_str(&clicks.guidance(&geom));
            if let Some(hint) = &pending_count { messages[1].content.push_str(&format!("\n{hint}")); }
            if reading_source {
                messages[0].content.push_str("\nIf this document is the source, NOTE the requested facts and FOCUS the next required app in the same reply. If missing, ASK_USER. Never edit a source to read it.");
            }
            if dynamic {
                messages[0].content.push_str("\nThe page is animated. While pixels change use only KEY cmd+t (ctrl+t on Windows), SWITCH_TAB, KEY pagedown or KEY pageup for requested browser steps. Never repeat completed steps. No coordinates or typing until stable.");
            }
            if let Some(stable) = frame_data["frame_timing"]["stable_ms"].as_u64() {
                let age = frame_data["frame_timing"]["age_ms"].as_u64().unwrap_or_default();
                let elapsed = started.elapsed().as_millis();
                messages[1].content.push_str(&format!(
                    "\nTiming: task {elapsed}ms, sampled window stable ~{stable}ms, frame age {age}ms. Stability alone does not prove completion. Prefer WAIT_FOR over repeated clicks while loading."));
            }
            if visits.final_return(&geom.app) {
                messages[0].content.push_str("\nThe requested round trip is complete. The source was already revisited and you are back at the final destination. Stay here. Inspect and finish only the remaining destination steps.");
            }
            if let Some(app) = visits.pending() {
                messages[0].content.push_str(&format!("\nNext required foreground observation: {app}. Finish this stage and visit it in the requested order before DONE."));
            }
            if no_progress_rounds > 0 {
                messages[0].content.push_str("\nCorrection: reply with exactly ONE valid plain command line. No JSON, narration, markdown, or punctuation prefix. If stuck, ASK_USER with the actual obstacle.");
            }
            #[cfg(any(windows, target_os="macos"))]
            messages[0].content.push_str("\nDRAG <x> <y> <to_x> <to_y> uses normalized 0–1000 coordinates. Only for a requested same-window gesture on a visible canvas or slider. Verify on the next frame. Do not drag files or drop onto destructive targets.");
            if let Some(missing) = requirements.missing().filter(|_| rejected_completion.is_some() || visits.pending().is_none()) {
                messages[0].content.push_str(&format!("\nOutstanding goal: {missing}。"));
            }
            if requirements.create_document && completion::is_editor(&geom.app) {
                messages[0].content.push_str(if requirements.requested_document {
                    "\nNew document already requested. Check the blank document before typing. Do not repeat New."
                } else {
                    "\nDo not edit an existing document. Create the requested blank document first, then observe before typing."
                });
            }
            if record.facts.contains_key("email") {
                messages[0].content.push_str("\nThe source email is already recorded. Never NOTE email again from the destination app or account header. Use TYPE_FACT email or FILL <field>=$email. ASK_USER if the source identity is uncertain.");
            }
            if let Some((_, reason)) = review {
                messages[0].content.push_str(&format!("\nStrategy review: {reason} Check the latest frame and saved facts. Choose one DIFFERENT, reversible step. Do not repeat previous input. If uncertain, ASK_USER."));
            }

            // Bound model latency separately from capture and native dispatch.
            if std::time::Instant::now() >= run_deadline {
                return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted, "时间预算已用完，不再启动新一轮推理。"));
            }
            record.begin(model, role, round);
            sink.metric("plan_images", messages[1].parts.len() as u64);
            sink.mark("plan_start");
            let plan_start = std::time::Instant::now();
            let first_text_deadline = tokio::time::Instant::now() + Duration::from_secs(run_cfg.reasoning_timeout_secs);
            let remaining = || run_deadline.saturating_duration_since(std::time::Instant::now());
            let opening = tokio::time::timeout(
                remaining().min(PLAN_STREAM_TIMEOUT),
                self.client.chat_stream(&messages, &[], model),
            );
            let Some(opened) = watch.until(sink, opening).await? else {
                scene_restarts += 1;
                sink.mark("scene_cancel_at");
                sink.metric("cancel_open",plan_start.elapsed().as_millis() as u64);
                history.push("Window changed while connecting. Replan on a fresh frame.".into());
                prev_acted = false;
                continue;
            };
            let stream = match opened {
                Err(_) if remaining().is_zero() => return Ok(DesktopOutcome::new(
                    DesktopStatus::BudgetExhausted, "建流期间时间预算已用完，已停止操作。")),
                Err(_) | Ok(Err(laji_core::AgentError::ModelRetryable(_)))
                    if promoted && !promotion_closed && review.is_none() && recoveries < 2
                        && round < max_rounds && !remaining().is_zero() => {
                    fast_cfg = dispatch::planner_config(&self.planner);
                    promotion_closed = true;
                    recovering = true;
                    recoveries += 1;
                    visuals = visual_history::History::default();
                    sink.mark("planner_restored");
                    continue;
                }
                Err(_) | Ok(Err(laji_core::AgentError::ModelRetryable(_)))
                    if recoveries < 2 && round < max_rounds && !remaining().is_zero() => {
                    recoveries += 1;
                    recovering = true;
                    sink.progress("模型连接暂时中断，重新观察窗口".into(), round, max_rounds);
                    tokio::time::sleep(Duration::from_millis(200 * recoveries)).await;
                    continue;
                }
                Err(_) => return Err("视觉规划建流超时，已停止本轮操作".into()),
                Ok(result) => result.map_err(|e| format!("视觉规划请求失败：{e}"))?,
            };

            let mut truncated = false;
            let mut stream = pipeline::Pending::new(stream);
            let mut line_buf = String::new();
            let mut received_text = false;
            let mut reasoning_chars: usize = 0;
            let mut executed_in_round: u32 = 0;
            #[derive(Clone, Copy, PartialEq, Eq)]
            enum RoundSkip {
                None,
                LabelMissing,
                Duplicate,
                NoteOnly,
            }
            let mut round_skip = RoundSkip::None;
            let mut duplicate_desc: Option<String> = None;
            let mut did_navigate = false;
            let mut batch_aborted = false;
            let mut pending_done: Option<String> = None;
            let mut terminal: Option<DesktopOutcome> = None;
            let mut drain_until = None;
            let mut interrupted = None;
            let mut acknowledged = Vec::new();
            // A fresh click in this batch does not make a previously dispatched
            // TYPE/Enter safe to replay later in the same response.
            let guard_previous_batch = std::mem::take(&mut recovering) || review.is_some();

            let process_line = |line: &str| parse_stream_action(line);

            loop {
                // A terminal action or failed batch already decides the outcome.
                // Allow buffered usage to arrive, but do not wait for generated filler.
                let draining = batch_aborted || terminal.is_some();
                let idle = if draining {
                    let deadline = drain_until.get_or_insert_with(||
                        std::time::Instant::now() + Duration::from_millis(100));
                    deadline.saturating_duration_since(std::time::Instant::now())
                } else {
                    Duration::from_secs(15)
                };
                if draining && idle.is_zero() { break; }
                if !draining && remaining().is_zero() {
                    return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted, format!("视觉规划时间预算已用完。已尝试 {total_actions} 个动作，勿重放。")));
                }
                // Continuous reasoning resets stream idle time without producing
                // an action. Replan once before it consumes an entire response.
                // Never interrupt a partial command, a write, or a terminal reply.
                let reasoning_only = !draining && !received_text && executed_in_round == 0
                    && !slow_start_retried && recoveries < 2 && round < max_rounds
                    && record.samples.last().is_some_and(|sample| sample.reasoning_seen)
                    && remaining() > Duration::from_secs(12);
                let receive = async { tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(first_text_deadline), if reasoning_only => {
                        None
                    }
                    result = tokio::time::timeout(remaining().min(idle), stream.recv()) => Some(result),
                }};
                if draining { watch.disarm(); }
                let Some(received) = watch.until(sink, receive).await? else {
                    scene_restarts += 1;
                    sink.mark("scene_cancel_at");
                    sink.metric("cancel_plan",plan_start.elapsed().as_millis() as u64);
                    history.push("Window changed during planning. Pending commands discarded. Re-observe.".into());
                    sink.progress("窗口已更新，重新定位".into(), round, max_rounds);
                    prev_acted = false;
                    continue 'rounds;
                };
                let Some(next) = received else {
                    slow_start_retried = true;
                    interrupted = Some("模型持续推理超时仍无指令");
                    break;
                };
                let chunk = match next {
                    Ok(None) if !draining => {
                        interrupted = Some("模型流提前结束");
                        break;
                    }
                    Ok(None) => break,
                    Err(_) | Ok(Some(Err(_))) if draining => break,
                    Err(_) if remaining().is_zero() => return Ok(DesktopOutcome::new(
                        DesktopStatus::BudgetExhausted, "规划期间时间预算已用完，已停止操作。")),
                    Err(_) => {
                        interrupted = Some("模型响应空闲超过 15 秒");
                        break;
                    }
                    Ok(Some(Err(laji_core::AgentError::ModelRetryable(_)))) => {
                        interrupted = Some("模型连接暂时中断");
                        break;
                    }
                    Ok(Some(item)) => item.map_err(|e| format!("视觉流中断：{e}"))?,
                };
                // A clean Done flushes an unterminated final line through the
                // same validation and cancellation path. A truncated stream cannot.
                evidence::observe(record.samples.last_mut().unwrap(), model, plan_start, &chunk);
                let finished = matches!(chunk, ModelChunk::Done { .. });
                let delta = match chunk {
                    ModelChunk::TextDelta(text) => text,
                    ModelChunk::Done { usage } => {
                        if let Some(tx) = &self.usage {
                            let _ = tx.send((model.clone(), usage));
                        }
                        if draining || line_buf.trim().is_empty() { break; }
                        "\n".to_owned()
                    }
                    ModelChunk::Truncated if !draining => {
                        // Providers emit usage in Done after length. Drain it for
                        // accounting, but never flush a partial line as a command.
                        interrupted = Some("模型输出达到上限");
                        truncated = true;
                        line_buf.clear();
                        batch_aborted = true;
                        continue;
                    }
                    ModelChunk::ReasoningDelta(r) => {
                        reasoning_chars += r.len();
                        continue;
                    }
                    _ => continue,
                };
                if line_buf.len() + delta.len() > 16384 {
                    return Err("桌面指令超过长度限制，已停止。".into());
                }

                if !received_text && !delta.trim().is_empty() && !finished {
                    received_text = true;
                    tracing::info!(round, first_text_ms = plan_start.elapsed().as_millis() as u64,
                        "desktop first model text");
                }
                if draining {
                    continue;
                }
                line_buf.push_str(&delta);
                while let Some(pos) = line_buf.find('\n') {
                    let line: String = line_buf.drain(..=pos).collect();
                    let parsed = process_line(&line);
                    if let Some(summary) = pending_done.as_mut() {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() && trimmed != "```" {
                            if parsed.is_some() {
                                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                    "完成声明后还有其他指令，已停止，未执行后续操作。"));
                            }
                            summary.push('\n');
                            summary.push_str(trimmed);
                        }
                        continue;
                    }
                    if labels_only {
                        let allowed = match &parsed {
                            Some(StreamAction::ClickLabel(name)) =>
                                executed_in_round == 0 && name.chars().count() >= 2 && goal.contains(name),
                            Some(StreamAction::Fill {name,value,..}) =>
                                executed_in_round == 0 && name.chars().count() >= 2 && goal.contains(name)
                                    && !value.is_empty() && goal.contains(value) && !value.starts_with('$'),
                            Some(StreamAction::Verify | StreamAction::Wait(_)) if executed_in_round > 0 => true,
                            None if line.trim().is_empty() => true,
                            Some(StreamAction::AskUser(_) | StreamAction::Blocked(_)) => true,
                            _ => false,
                        };
                        if !allowed {
                            round_skip = RoundSkip::LabelMissing;
                            history.push("Recheck on the full image. No ungrounded command was dispatched.".into());
                            batch_aborted = true;
                            break;
                        }
                    }
                    if parsed.is_none() && !line.trim().is_empty()
                        && !line.trim().starts_with('#') && !matches!(line.trim(), "```" | "```text") {
                        // A missed target invalidates later TYPE/KEY commands.
                        history.push("Invalid command. Check current focus and replan.".into());
                        batch_aborted = true;
                        break;
                    }
                    if let Some(act) = parsed {
                        if !watch.allows(&act) {
                            history.push(if reading_source { "Only NOTE, FOCUS the requested next app or ASK_USER while the source repaints." } else { "Animated page invalidated this command. No coordinate, text or completion accepted. Use a safe browser key or a tab command." }.into());
                            round_skip = RoundSkip::Duplicate;
                            batch_aborted = true;
                            break;
                        }
                        let act = match act {
                            StreamAction::Note(raw) => {
                                if executed_in_round != 0 {
                                    history.push("Observe the new frame before recording facts.".into());
                                    batch_aborted = true;
                                    break;
                                }
                                stage = planner::Stage::Fill;
                                if let Err(err) = record.note(&raw) {
                                    match err {
                                        evidence::NoteError::Conflict(msg) => {
                                            let key = raw.split_once('=').map(|(k,_)|k.trim().to_ascii_lowercase().replace('-',"_")).unwrap_or_default();
                                            return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                                format!("{msg}在 {} 中记录 {key} 时与之前的值不同。已保留原记录并停止，未采用新值。",geom.app)));
                                        }
                                        evidence::NoteError::Recoverable(msg)
                                        | evidence::NoteError::Sensitive(msg) => {
                                            history.push(format!("NOTE ignored: {msg}"));
                                            continue;
                                        }
                                    }
                                }
                                if round_skip == RoundSkip::None {
                                    round_skip = RoundSkip::NoteOnly;
                                }
                                continue;
                            }
                            other => other,
                        };
                        let fact_key = match &act {
                            StreamAction::TypeFact(key) => Some(key.as_str()),
                            StreamAction::Fill { value, .. } => value.strip_prefix('$'),
                            _ => None,
                        };
                        let mut fact_dispatch = None;
                        let act = if let Some(key) = fact_key {
                            let Some((name, saved)) = record.lookup(key) else {
                                if fact_replanned || record.facts.is_empty() || round == max_rounds {
                                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                                        "记录名无法匹配，未执行这次输入。已提取的字段保留在 extracted 中，请核对当前界面，勿重做已完成步骤。"));
                                }
                                fact_replanned = true;
                                history.push("Unknown fact key. No input dispatched for that command. Check the current field and existing content first. Use only an exact key from Facts, never a value or prefix. Do not redo the lookup or repeat previous input.".into());
                                batch_aborted = true;
                                break;
                            };
                            fact_dispatch = Some(name);
                            match act {
                                StreamAction::Fill { name, .. } => StreamAction::Fill {
                                    name, value: saved.clone(), point: None,
                                },
                                _ => StreamAction::Type(saved.clone()),
                            }
                        } else { act };
                        match act {
                            StreamAction::WaitFor(label) => {
                                expected_label = Some(label);
                                wait_for_change = Some(150);
                                executed_in_round += 1;
                                sink.progress("等待目标控件".into(),round,max_rounds);
                                batch_aborted = true;
                                break;
                            }
                            StreamAction::Verify => {
                                if executed_in_round == 0 {
                                    history.push("This is already the post-action image. Check it directly and report DONE if satisfied. Do not issue standalone VERIFY.".into());
                                }
                                if requirements.missing().is_none() && visits.pending().is_none() && executed_in_round > 0 && !checked_once && record.facts.is_empty() && !acknowledged.iter().any(|a|matches!(a,StreamAction::Append(_) | StreamAction::Type(_) | StreamAction::Fill{..})) && geom.pid.is_some() && geom.window.is_some() {
                                    verifier.pending = Some(geom.clone());
                                    checked_once = true;
                                }
                                batch_aborted = true;
                                break;
                            }
                            StreamAction::Done(_) if executed_in_round != 0 => {
                                // This reply was planned against the pre-action image.
                                history.push("Verify the result on the new frame before DONE. Do not replay.".into());
                                batch_aborted = true;
                                break;
                            }
                            StreamAction::Done(_) if handoff.is_some() => {
                                sink.mark("handoff_premature");
                                return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,"尚未核实全部步骤，已停止。"));
                            }
                            StreamAction::Done(summary) => {
                                pending_done = Some(summary);
                                continue;
                            }
                            StreamAction::AskUser(reason) => {
                                terminal = Some(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                    format!("等待用户确认：{reason}")));
                                break;
                            }
                            StreamAction::Blocked(reason) => {
                                if target.tab.is_none() && total_actions == 0 && executed_in_round == 0
                                    && page_scope.is_none() && review.is_none() {
                                    if let Some(hint) = strategy.recover_target(goal, &geom, sink,
                                        round, max_rounds, remaining()).await? {
                                        history.push(hint);
                                        visuals = visual_history::History::default();
                                        continue 'rounds;
                                    }
                                }
                                terminal = Some(DesktopOutcome::new(DesktopStatus::Blocked,
                                    format!("操作受阻：{reason}")));
                                break;
                            }
                            other => {
                                if executed_in_round > 0 && (matches!(other, StreamAction::ClickLabel(_) | StreamAction::Drag{..})
                                    || (matches!(other, StreamAction::Fill{..}) && !acknowledged.iter().all(|a| matches!(a, StreamAction::Fill{..})))) {
                                    // A previous write can move a control even within the same HWND.
                                    batch_aborted = true;
                                    break;
                                }
                                let is_fill = matches!(other, StreamAction::Fill { .. });
                                let missing_label = match &other {
                                    StreamAction::ClickLabel(name) => Some(name.clone()),
                                    _ => None,
                                };
                                let other_snapshot = other.clone();
                                let other = match controls::resolve(other, ui_summary) {
                                    controls::Gate::Allow(action) => action,
                                    controls::Gate::Confirm => match controls::allow_explicit_send(&other_snapshot, ui_summary, goal) {
                                        Some(allowed) => {
                                            sink.mark("explicit_send_allowed");
                                            allowed
                                        }
                                        None => return Ok(DesktopOutcome::new(
                                            DesktopStatus::NeedsInput, "操作可能发送、提交或删除内容，已在执行前停止，请确认。")),
                                    },
                                    controls::Gate::Replan => {
                                        round_skip = RoundSkip::LabelMissing;
                                        if is_fill {
                                            history.push("FILL target not found in UI controls for this frame. Re-observe. Never guess a field, clear it or type into existing text. If the target is ambiguous, ASK_USER.".into());
                                        } else if let Some(name) = missing_label {
                                            if !controls::missing(ui_summary,&name) {
                                                history.push("Duplicate labels. Require a unique identity before clicking. Never choose by position alone.".into());
                                                batch_aborted = true;
                                                break;
                                            }
                                            if !ground_attempted && self.grounder.is_some() && geom.frontmost
                                                && geom.window.unwrap_or(0)>0 && geom.pid.unwrap_or(0)>0
                                                && geom.revision.is_some() && goal.contains(&name) {
                                                locate_next = Some((geom.clone(),name.clone()));
                                                ground_attempted = true;
                                            }
                                            history.push(format!("CLICK_LABEL \"{name}\" was not uniquely found in the accessibility tree for this frame (common for web modals or canvas buttons). Do NOT repeat CLICK_LABEL \"{name}\" — look at the screenshot and use CLICK <x> <y> (0-1000 coordinates) directly on the visible button instead."));
                                        } else {
                                            history.push("Label missing or ambiguous. Inspect the current image and use CLICK <x> <y> (0-1000 coordinates) instead.".into());
                                        }
                                        batch_aborted = true;
                                        break;
                                    }
                                };
                                if let StreamAction::Wait(ms) = &other {
                                    // An explicit wait already consumes the next observation budget.
                                    // Wait on driver pixels instead of sleeping then waiting again.
                                    sink.metric("wait_command_round", round.into());
                                    sink.metric("wait_command_ms", *ms);
                                    wait_for_change = Some(*ms);
                                }
                                if matches!(other, StreamAction::Navigate(_) | StreamAction::Open(_)) {
                                    did_navigate = true;
                                }
                                if remaining().is_zero() {
                                    return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
                                        "桌面执行时间已用完，剩余动作已丢弃。"));
                                }
                                if matches!(&other,StreamAction::Focus(app) | StreamAction::Open(app)
                                    if visits.replay(&geom.app,app)) {
                                    sink.mark("return_replay_prevented");
                                    history.push("Already returned to final destination. Do not revisit the source again. Finish the remaining actions here.".into());
                                    round_skip = RoundSkip::Duplicate;
                                    batch_aborted = true;
                                    break;
                                }
                                let frame_changed = frame_data["changed"] != false;
                                if clicks.blocked(goal,&geom,ui_summary,&other,frame_changed) {
                                    sink.metric("repeat_prevented",1);
                                    history.push("Explicit one-click limit. Dispatch suppressed. Inspect the result, continue with the next requested control, or ASK_USER if the result cannot be verified.".into());
                                    round_skip = RoundSkip::Duplicate;
                                    batch_aborted = true;
                                    break;
                                }
                                if stalled.as_ref().is_some_and(|(_,_,a)| a.same_or_near(&other))
                                    || guard_previous_batch
                                    && last_batch.iter().any(|a: &StreamAction| a.same_or_near(&other))
                                {
                                    round_skip = RoundSkip::Duplicate;
                                    let desc = other.progress_detail();
                                    duplicate_desc = Some(desc.clone());
                                    let is_stalled = stalled.as_ref().is_some_and(|(_,_,a)| a.same_or_near(&other));
                                    if !is_stalled && matches!(other, StreamAction::Focus(_)) {
                                        history.push(format!(
                                            "Skipped duplicate `{desc}` because it was already dispatched in the previous batch; continued with remaining actions."
                                        ));
                                        continue;
                                    }
                                    history.push(format!(
                                        "Skipped duplicate `{desc}` because it was already dispatched in the previous batch. Inspect the current screen and continue with the next missing step."
                                    ));
                                    batch_aborted = true;
                                    break;
                                }
                                if let Some((_, _, cause)) = strategy.last_failure.as_ref().filter(|(prev,n,_)| *n >= 2 && prev.same_or_near(&other)) {
                                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                                        format!("{} 的{}连续失败两次（{cause}），已阻止再次重试。", active_app.as_deref().unwrap_or(&geom.app), other.label())));
                                }
                                if let StreamAction::Focus(target) = &other {
                                    if geom.frontmost && executed_in_round == 0
                                        && active_app.as_deref().is_some_and(|a|completion::same_app(a,target))
                                        && last_batch.iter().any(|a|matches!(a, StreamAction::Focus(prev)
                                            if completion::same_app(prev,target))) {
                                        round_skip = RoundSkip::Duplicate;
                                        history.push("The focused target is already foreground. Do NOT FOCUS again. Inspect the visible controls and act directly. Use SWITCH_TAB only for browser tabs.".into());
                                        continue;
                                    }
                                }
                                if handoff.as_ref().is_some_and(|h| !h.accepts(ui_summary,&other)) {
                                    sink.mark("handoff_unexpected_action");
                                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                        "当前操作与待核实的按钮不一致，未执行。"));
                                }
                                if verifier.navigation.blocked(&other, &geom) {
                                    sink.metric("repeat_prevented", 1);
                                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                        format!("两次{}后目标窗口和标题仍未变化，已停止重复操作。", other.label())));
                                }
                                // Own changes after dispatch must not invalidate this batch.
                                watch.disarm();
                                executed_in_round += 1;
                                total_actions += 1;
                                let step_detail = other.progress_detail();
                                recent_trail.push(step_detail.clone());
                                if recent_trail.len() > 3 {
                                    recent_trail.remove(0);
                                }
                                sink.progress(format!("第 {round} 轮 · {step_detail}"), round, max_rounds);
                                let dispatch = std::time::Instant::now();
                                tracing::info!(round, total_actions, action = other.label(),
                                    dispatch_ms = started.elapsed().as_millis() as u64, "desktop action dispatch");
                                match self
                                    .dispatch_guarded(&other, &mut active_app, &geom, sink, requirements.protect_new_fields(&geom),
                                        handoff.as_ref().and_then(controls::Handoff::planned_button))
                                    .await
                                {
                                    Ok(desc) => {
                                        tracing::info!(round, total_actions,
                                            action_ms = dispatch.elapsed().as_millis() as u64, "desktop action acknowledged");
                                        if !matches!(other,StreamAction::Wait(_)) { stalled = None; }
                                        strategy.acknowledged();
                                        clicks.ack(goal,&geom,ui_summary,&other);
                                        requirements.ack(&other,&geom);
                                        if !matches!(other, StreamAction::Wait(_)) {
                                            stage = planner::Stage::after(&other);
                                            acknowledged.push(other.clone());
                                        }
                                        if let Some(key) = fact_dispatch {
                                            history.push(format!("R{round}: dispatched fact {key}. Verify on screen before any retry. Do not repeat if present."));
                                        } else {
                                            let outcome = if matches!(other, StreamAction::Click{..} | StreamAction::Drag{..}) {
                                                "dispatched; verify effect on the next frame"
                                            } else { "ok" };
                                            history.push(format!("R{round}: {desc} -> {outcome}"));
                                        }
                                    }
                                    Err(e) if matches!(other, StreamAction::SwitchTab(_)) && e.contains("E_AMBIGUOUS_WINDOW") => {
                                        sink.mark("switch_tab_ambiguous");
                                        history.push("SWITCH_TAB matched multiple browser tabs. Stay on the current page and act directly on the visible controls (do NOT repeat SWITCH_TAB with that keyword).".into());
                                        batch_aborted = true;
                                        break;
                                    }
                                    Err(e) if is_fatal_interrupt(&e) => return Err(e),
                                    Err(e) if e.contains("E_OPEN_UNCONFIRMED") => {
                                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked, e));
                                    }
                                    Err(_) if handoff.is_some() => {
                                        sink.mark("handoff_dispatch_failed");
                                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                                            "无法确认按钮身份或点击回执，已停止，未补点。"));
                                    }
                                    Err(e) if e.contains("E_REOBSERVE") && matches!(other,StreamAction::Focus(_)) => {
                                        history.push("Focus transition pending. Inspect the new target frame before acting. If already foreground do not focus again.".into());
                                        batch_aborted = true;
                                        break;
                                    }
                                    Err(e) if e.contains("E_APPROVAL_TIMEOUT") => {
                                        return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,e));
                                    }
                                    Err(e) if e.contains("E_APP_DENIED") => {
                                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked, e));
                                    }
                                    Err(e) if e.contains("E_CONFIRM_REPLACE") => {
                                        return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,
                                            "请在文稿中核对查找内容、替换内容及影响范围，确认后手动执行替换。"));
                                    }
                                    Err(e) if e.contains("E_FIELD_NOT_EMPTY") => {
                                        if completion::is_browser(&geom.app) && !browser_field_rechecked {
                                            browser_field_rechecked = true;
                                            sink.mark("field_not_empty_recheck");
                                            history.push("Browser input field could not be confirmed empty via AX (E_FIELD_NOT_EMPTY). Inspect the fresh screenshot: if it already contains unrelated user text, DO NOT overwrite it — click the intended empty field or ASK_USER; if it is the intended empty compose box (or has only placeholder/signature), click inside the empty area and continue.".into());
                                            batch_aborted = true;
                                            wait_for_change = Some(150);
                                            break;
                                        }
                                        let status = if completion::is_browser(&geom.app) {
                                            DesktopStatus::Blocked
                                        } else {
                                            DesktopStatus::NeedsInput
                                        };
                                        return Ok(DesktopOutcome::new(status,
                                            "未确认当前输入框为空，已在输入前停止，避免修改已有内容。"));
                                    }
                                    Err(e) if e.contains("E_WRITE_UNCERTAIN") => {
                                        if completion::is_browser(&geom.app) && !browser_write_rechecked {
                                            browser_write_rechecked = true;
                                            sink.mark("write_uncertain_recheck");
                                            history.push("A browser text write could not be read back via AX (E_WRITE_UNCERTAIN). The batch was stopped before any subsequent key/action. Inspect the FRESH screenshot to check whether the text actually appeared: if visible, DO NOT retype it — continue with the next field or confirmation; if NOT visible, try a different input method or ASK_USER.".into());
                                            batch_aborted = true;
                                            wait_for_change = Some(200);
                                            break;
                                        }
                                        let status = if completion::is_browser(&geom.app) {
                                            DesktopStatus::Blocked
                                        } else {
                                            DesktopStatus::NeedsInput
                                        };
                                        return Ok(DesktopOutcome::new(status, "字段已尝试写入但未能回读，已暂停以免重复填写。"));
                                    }
                                    Err(e) => {
                                        let count = strategy.rejected(&other, &e);
                                        let hint = if count >= 2 {
                                            " [hint: same action failed repeatedly, do NOT repeat it; try a different control, SWITCH_TAB, OPEN, or ASK_USER]"
                                        } else {
                                            ""
                                        };
                                        history.push(format!("R{round}: {} -> err: {e}{hint}", other.label()));
                                        batch_aborted = true;
                                        break;
                                    }
                                }
                                if let Some(h) = handoff.as_mut() {
                                    h.phase = if h.phase == controls::Phase::First {
                                        sink.mark("handoff_armed");
                                        controls::Phase::Count(0)
                                    } else {
                                        sink.mark("handoff_final_requested");
                                        controls::Phase::FinalRead
                                    };
                                    batch_aborted = true;
                                    break;
                                }
                                if (requirements.protect_new_fields(&geom) && matches!(other, StreamAction::Click { .. })) || dynamic || review.is_some() || executed_in_round >= 5 || matches!(other, StreamAction::Drag { .. } | StreamAction::Hover { .. } | StreamAction::Open(_) | StreamAction::Focus(_) | StreamAction::Navigate(_) | StreamAction::SwitchTab(_) | StreamAction::Wait(_)) {
                                    batch_aborted = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                if finished { break; }
            }

            tracing::info!(round, executed_in_round, batch_aborted,
                elapsed_ms = plan_start.elapsed().as_millis() as u64, "desktop planning and dispatch");
            if let Some(summary) = pending_done.filter(|_| interrupted.is_none() && !batch_aborted) {
                if completion::needs_user(&summary) {
                    return Ok(DesktopOutcome::new(DesktopStatus::NeedsInput,summary));
                }
                if completion::partial(&summary) {
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,summary));
                }
                if stalled.as_ref().is_some_and(|(_,_,a)| matches!(a, StreamAction::Click{..})) {
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                        "点击已下发，但没有观察到目标变化，无法确认完成。未自动补点。"));
                }
                if let Some(hint) = pending_count {
                    if premature || round == max_rounds {
                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked,"当前界面计数与要求不一致，未确认完成。"));
                    }
                    premature = true;
                    history.push(hint);
                    prev_acted = false;
                    continue;
                }
                if let Some(missing) = requirements.missing() {
                    if rejected_completion.as_ref() == Some(&missing) || round == max_rounds {
                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked, format!("未确认完成。{missing}。")));
                    }
                    rejected_completion = Some(missing.clone());
                    history.push(format!("DONE rejected. {missing}。"));
                    prev_acted = false;
                    continue;
                }
                if let Some(app) = visits.pending() {
                    if premature || round == max_rounds {
                        return Ok(DesktopOutcome::new(DesktopStatus::Blocked,format!("尚未观察到 {app}，无法确认整项任务完成。")));
                    }
                    premature = true;
                    history.push(format!("Premature DONE rejected. Continue with {app} without repeating completed work."));
                    prev_acted = false;
                    continue;
                }
                return Ok(DesktopOutcome::new(DesktopStatus::Completed,summary));
            }
            if let Some(done_msg) = terminal {
                return Ok(done_msg);
            }
            last_round_wrote_text = acknowledged.iter().any(|a| {
                matches!(a, StreamAction::Append(_) | StreamAction::Type(_) | StreamAction::TypeFact(_) | StreamAction::Fill{..})
            });
            let round_has_ack = !acknowledged.is_empty();
            verifier.progress.dispatched(&geom, &frame_data, &acknowledged);
            if round_has_ack {
                if requirements.missing().is_none() && visits.pending().is_none() && !checked_once && self.has_fast_judge() && interrupted.is_none()
                    && acknowledged.iter().all(|a|matches!(a, StreamAction::Fill{..}))
                    && record.facts.is_empty() && !batch_aborted {
                    verifier.pending = Some(geom.clone());
                    checked_once = true;
                }
                if !batch_aborted && interrupted.is_none() && !did_navigate && wait_for_change.is_none() {
                    let is_realtime = matches!(model.provider.as_str(), "qwen_realtime" | "openrouter_realtime");
                    wait_for_change = perception::field_wait(&acknowledged,sink.verified_field(round))
                        .or_else(|| {
                            let local_only = !acknowledged.is_empty() && acknowledged.iter().all(|a| matches!(a,
                                StreamAction::Click{..}|StreamAction::Type(_)|StreamAction::Fill{..}|StreamAction::Append(_)));
                            local_only.then_some(if is_realtime { 80 } else { 160 })
                        });
                }
                last_batch = acknowledged;
            }
            if truncated && review.is_none() { fast_cfg.max_output_tokens = 8192; }
            if let Some(reason) = interrupted {
                drop(stream);
                tracing::warn!(round, recoveries, executed_in_round, reason, "desktop planner interrupted");
                if remaining().is_zero() {
                    return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
                        "已到时间上限，未重放已完成的操作。"));
                }
                if recoveries >= 2 || round == max_rounds {
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked,
                        format!("{reason}，已达到恢复或轮次上限。已丢弃残缺指令，未自动重放。")));
                }
                recoveries += 1;
                recovering = true;
                history.push(format!("R{round}: Stream interrupted. Discard partial output. Inspect the fresh image and facts. Continue only missing steps. Never repeat acknowledged actions. Output one short command now."));
                sink.progress(format!("{reason}，保留进度并重新观察（{recoveries}/2）"), round, max_rounds);
                prev_acted = executed_in_round > 0;
                prev_navigated = did_navigate;
                continue;
            }
            if executed_in_round == 0 {
                no_progress_rounds += 1;
                prev_acted = false;
                prev_navigated = false;
                tracing::warn!(round, no_progress_rounds, reasoning_chars, "desktop round produced no executed action");
                if no_progress_rounds == 2 && !matches!(round_skip, RoundSkip::Duplicate) {
                    strategy.request("Two rounds produced no actionable command.");
                }
                match round_skip {
                    RoundSkip::NoteOnly => {
                        sink.mark("plan_note_only");
                        if no_progress_rounds == 2 {
                            history.push("NOTE already recorded. Do NOT repeat NOTE with no action — output your next concrete action (CLICK, TYPE, KEY, OPEN, DONE, or ASK_USER) now.".into());
                        }
                    }
                    RoundSkip::LabelMissing => { sink.mark("plan_label_missing"); }
                    RoundSkip::Duplicate => {
                        sink.mark("plan_duplicate");
                        if let Some(d) = duplicate_desc.take() {
                            history.push(format!("Duplicate action `{d}` blocked (already dispatched with no progress). Do NOT repeat `{d}`. Choose a DIFFERENT coordinate or control, use a confirm key, or return ASK_USER."));
                        } else {
                            history.push("Duplicate action blocked (already dispatched with no progress). Do NOT repeat it. Choose a different action (e.g. confirm key, move focus to next field, or another control) or return BLOCKED / ASK_USER.".into());
                        }
                    }
                    RoundSkip::None => {
                        sink.mark(if received_text { "plan_unparsed" } else { "plan_empty" });
                        if !received_text {
                            history.push(format!("R{round}: no valid command (empty text). Use one supported command or ASK_USER."));
                        } else {
                            history.push(format!("R{round}: unparsed output. Output ONLY one raw command (CLICK <x> <y>, TYPE <text>, KEY <chord>, OPEN <app>, DONE <msg>, or ASK_USER <q>)."));
                        }
                    }
                }
                if no_progress_rounds >= 3 {
                    let msg = match round_skip {
                        RoundSkip::NoteOnly => "连续三轮只记录 NOTE 未执行任何操作，已停止。".to_string(),
                        RoundSkip::LabelMissing => format!("连续三轮未能通过控件树定位到目标控件，已停止。（建议改用坐标点击）"),
                        RoundSkip::Duplicate => format!("连续三轮重复执行已派发的动作被拦截，已停止。"),
                        RoundSkip::None => format!("连续三轮未解析到有效桌面指令，已停止。"),
                    };
                    return Ok(DesktopOutcome::new(DesktopStatus::Blocked, msg));
                }
            } else {
                scene_restarts = 0;
                no_progress_rounds = 0;
                prev_acted = true;
                prev_navigated = did_navigate;
            }
        }

        Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
            format!("已达到 {max_rounds} 轮上限，尝试了 {total_actions} 个动作，未确认目标达成。{}", format_trail(&recent_trail))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock_model::{MockModelClient, MockStep};
    #[tokio::test]
    async fn decision_has_no_tools_or_history_and_rejects_instructions() {
        let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text("READY; click".into())]]));
        let mut cfg = ModelConfig::direct("test","fast","");
        assert!(observer(client.clone(),None,&cfg,MediaLimits::default(), None).is_none());
        cfg.supports_vision = true;
        let service = observer(client.clone(),Some(&cfg),&cfg,MediaLimits::default(), None).unwrap();
        let (tx, rx) = watch::channel(None);
        tx.send(Some((1, "eA==".into()))).unwrap();
        drop(tx);
        assert!(service.observe("loaded?",rx).await.unwrap().ends_with("UNKNOWN"));
        assert_eq!(client.seen.lock().unwrap()[0].len(),2);
        assert!(client.seen_tools.lock().unwrap()[0].is_empty());
    }

    #[tokio::test]
    async fn newer_frame_invalidates_slow_verdict() {
        let client = Arc::new(MockModelClient::new(vec![vec![MockStep::SlowText {
            delay: Duration::from_millis(20), text: "READY".into(),
        }]]));
        let mut cfg = ModelConfig::direct("test","fast","");
        cfg.supports_vision = true;
        let service = observer(client.clone(),Some(&cfg),&cfg,MediaLimits {
            max_images:1, ..MediaLimits::default()
        }, None).unwrap();
        let (tx,rx) = watch::channel(None);
        tx.send(Some((1,"first".into()))).unwrap();
        let producer = async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            tx.send(Some((2,"latest".into()))).unwrap();
        };
        let (verdict,_) = tokio::join!(service.observe("ready?",rx),producer);
        assert!(verdict.unwrap().contains("UNKNOWN"));
        assert_eq!(client.seen.lock().unwrap().len(),1);
    }

    #[test]
    fn obsolete_window_media_does_not_remove_user_uploads_or_current_frames() {
        let prompt = "使用内置 computer_use 浏览";
        let image = ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::InlineBase64 { data: "abc".into() },
        };
        let synthetic = ChatMessage::user_with_media("(Images attached from tool results)", vec![image.clone()]);
        let mut messages = vec![
            ChatMessage::tool_result("one","窗口截图 old.png"), synthetic.clone(),
            ChatMessage::user_with_media("see this",vec![image]),
            ChatMessage::user(prompt),
            ChatMessage::tool_result("two","窗口截图 new.png"), synthetic,
        ];
        assert_eq!(compact_old_results(&mut messages, prompt),3);
        assert!(messages[1].parts.is_empty());
        assert_eq!(messages[2].parts.len(),1);
        assert_eq!(messages[5].parts.len(),1);
    }

    #[test]
    fn earlier_results_are_shortened_only_for_explicit_desktop_requests() {
        let prompt = "使用内置 computer_use 打开 Chrome";
        let mut messages = vec![
            ChatMessage::system("policy"), ChatMessage::user("保留我的限制"),
            ChatMessage::tool_result("before","旧".repeat(3000)),
            ChatMessage::user(prompt), ChatMessage::tool_result("current","x".repeat(5000))
        ];
        assert_eq!(compact_old_results(&mut messages, "解释 computer_use"),0);
        assert!(compact_old_results(&mut messages, prompt)>6000);
        assert_eq!(messages[1].content,"保留我的限制");
        assert_eq!(messages[2].tool_call_id.as_deref(),Some("before"));
        assert_eq!(messages[4].content.len(),5000);
    }

    #[test]
    fn current_task_screenshots_are_capped_by_sliding_window() {
        let image = ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::InlineBase64 { data: "123456".into() },
        };
        let synthetic = ChatMessage::user_with_media(
            "(Images attached from tool results)",
            vec![image.clone()],
        );
        let mut messages = vec![
            ChatMessage::user("帮我打开 Gmail 看看"),
            ChatMessage::tool_result("c1", "窗口截图 s1.png"),
            synthetic.clone(),
            ChatMessage::tool_result("c2", "窗口截图 s2.png"),
            synthetic.clone(),
            ChatMessage::tool_result("c3", "窗口截图 s3.png"),
            synthetic.clone(),
            ChatMessage::tool_result("c4", "窗口截图 s4.png"),
            synthetic,
        ];
        // 4 张当前任务截图 → 只保留最近 2 张（s3, s4），s1 和 s2 被清理。
        let removed = compact_old_results(&mut messages, "帮我打开 Gmail 看看");
        assert_eq!(removed, 12);
        assert!(messages[2].parts.is_empty());
        assert!(messages[4].parts.is_empty());
        assert_eq!(messages[6].parts.len(), 1);
        assert_eq!(messages[8].parts.len(), 1);
    }

    #[test]
    fn stream_action_parser_and_coord_mapping() {
        assert_eq!(
            parse_stream_action("OPEN Google Chrome"),
            Some(StreamAction::Open("Google Chrome".into()))
        );
        assert_eq!(
            parse_stream_action("1. `CLICK 500, 250`"),
            Some(StreamAction::Click { x: 500.0, y: 250.0, kind: "click_at" })
        );
        assert_eq!(
            parse_stream_action("HOVER 80 760"),
            Some(StreamAction::Hover { x: 80.0, y: 760.0 })
        );
        assert_eq!(
            parse_stream_action("SCROLL 90 500 -360"),
            Some(StreamAction::Scroll { x: Some(90.0), y: Some(500.0), dy: -360 })
        );
        assert_eq!(
            parse_stream_action("SCROLL_DOWN"),
            Some(StreamAction::Scroll { x: None, y: None, dy: -600 })
        );
        assert_eq!(
            parse_stream_action("SCROLL_DOWN 500 500"),
            Some(StreamAction::Scroll { x: Some(500.0), y: Some(500.0), dy: -600 })
        );
        assert_eq!(
            parse_stream_action("SCROLL_UP 500 500 -300"),
            Some(StreamAction::Scroll { x: Some(500.0), y: Some(500.0), dy: 300 })
        );
        assert_eq!(
            parse_stream_action("  NAVIGATE https://mail.google.com/ "),
            Some(StreamAction::Navigate("https://mail.google.com/".into()))
        );
        assert_eq!(
            parse_stream_action("CLICK 500, 250"),
            Some(StreamAction::Click { x: 500.0, y: 250.0, kind: "click_at" })
        );
        assert_eq!(
            parse_stream_action("ASK_USER 确认发送邮件"),
            Some(StreamAction::AskUser("确认发送邮件".into()))
        );
        let geom = FrameGeometry {
            origin_x: 100.0,
            origin_y: 50.0,
            logical_w: 1000.0,
            logical_h: 800.0,
            ..Default::default()
        };
        assert_eq!(geom.map_norm(500.0, 250.0), (600.0, 250.0));
    }

    #[test]
    fn driver_timeout_must_not_launch_or_replay() {
        assert!(is_fatal_interrupt("E_DRIVER_TIMEOUT 桌面驱动 write 超时"));
        assert!(is_fatal_interrupt("E_USER_PAUSED"));
        assert!(!is_fatal_interrupt("E_REOBSERVE"));
        assert!(can_launch_after_focus_error("no matching visible window"));
        assert!(can_launch_after_focus_error("target_not_found"));
        assert!(!can_launch_after_focus_error("E_APP_DENIED"));
        assert!(!can_launch_after_focus_error("E_APP_BUSY"));
    }

    #[tokio::test]
    async fn modal_to_chat_to_profile_reobserves_and_drops_old_coordinates() {
        #[derive(Default)]
        struct WeCom(std::sync::Mutex<usize>);
        #[async_trait::async_trait]
        impl DesktopActionSink for WeCom {
            async fn exec(&self, req: Value) -> Result<Value, String> {
                let mut count = self.0.lock().unwrap();
                *count += 1;
                assert_eq!(req["app"], "wxwork");
                let frame = |window: i64, title: &str| Ok(json!({
                    "jpeg":"eA==","logical_w":1000,"logical_h":1000,"frontmost":true,
                    "app":"wxwork","pid":123,"window":window,"window_title":title
                }));
                match (*count, req["op"].as_str(), req["action"].as_str()) {
                    (1, Some("write"), Some("focus")) => Ok(json!({})),
                    (2, Some("frame"), _) => frame(51, "工作签名"),
                    (3, Some("write"), Some("click_at")) => {
                        assert_eq!(req["x"], 950.0);
                        Err("E_REOBSERVE 弹窗已关闭".into())
                    }
                    (4, Some("frame"), _) => Err("E_REOBSERVE 窗口切换中".into()),
                    (5, Some("frame"), _) => {
                        assert_eq!(req["wait_change"], false);
                        frame(52, "联系人聊天")
                    }
                    (6, Some("write"), Some("click_at")) => {
                        assert_eq!(req["x"], 200.0);
                        if cfg!(windows) { assert_eq!(req["window"], 52); }
                        Ok(json!({}))
                    }
                    (7, Some("frame"), _) => frame(53, "个人资料"),
                    _ => panic!("stale input or unexpected app switch: {req}"),
                }
            }
            fn progress(&self, _: String, _: u32, _: u32) {}
        }
        let client = Arc::new(MockModelClient::new(vec![
            vec![MockStep::Text("CLICK 950 30\nCLICK 700 700\n".into())],
            vec![MockStep::Text("CLICK 200 50\n".into())],
            vec![MockStep::Text("DONE 资料卡未公开邮箱\n".into())],
        ]));
        let mut cfg = ModelConfig::direct("test","fast","");
        cfg.supports_vision = true;
        let service = observer(client, Some(&cfg), &cfg, MediaLimits::default(), None).unwrap();
        let sink = WeCom::default();
        let out = service.run_task("查联系人邮箱", Some("wxwork"), 3, &sink).await.unwrap();
        assert!(out.summary.contains("未公开邮箱"), "{out:?}");
        assert_eq!(*sink.0.lock().unwrap(), 7);
    }

    #[tokio::test]
    async fn resume_discards_queued_input_and_observes_before_replanning() {
        #[derive(Default)]
        struct PausedSink(std::sync::Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl DesktopActionSink for PausedSink {
            async fn exec(&self, payload: Value) -> Result<Value, String> {
                let action = payload["action"].as_str().unwrap_or("frame");
                self.0.lock().unwrap().push(action.to_owned());
                match action {
                    "focus" | "click_at" => Err("E_REOBSERVE".into()),
                    "frame" if payload["op"] == "frame" => Ok(json!({
                        "jpeg":"eA==", "logical_w":800, "logical_h":600, "app":"chrome", "frontmost":true
                    })),
                    _ => panic!("unexpected action after resume: {payload}"),
                }
            }
            fn progress(&self, _: String, _: u32, _: u32) {}
        }
        let client = Arc::new(MockModelClient::new(vec![
            vec![MockStep::Text("CLICK 500 500\nTYPE stale\n".into()),
                 MockStep::SlowText {delay:Duration::from_secs(10), text:"TYPE stale again".into()}],
            vec![MockStep::Text("DONE checked\n".into())],
        ]));
        let mut cfg = ModelConfig::direct("test", "fast", "");
        cfg.supports_vision = true;
        let service = observer(client, Some(&cfg), &cfg, MediaLimits::default(), None).unwrap();
        let sink = PausedSink::default();
        tokio::time::timeout(Duration::from_secs(2), service.run_task("inspect", Some("chrome"), 2, &sink))
            .await.expect("must not wait for discarded model output").unwrap();
        assert_eq!(*sink.0.lock().unwrap(), ["focus", "frame", "click_at", "frame"]);
    }

    #[tokio::test]
    async fn streaming_task_executes_batched_lines_and_stops_on_ask_user() {
        use std::sync::Mutex;
        struct FakeSink {
            calls: Mutex<Vec<Value>>,
        }
        #[async_trait::async_trait]
        impl DesktopActionSink for FakeSink {
            async fn exec(&self, payload: Value) -> Result<Value, String> {
                self.calls.lock().unwrap().push(payload.clone());
                if payload["op"] == "frame" {
                    Ok(json!({
                        "jpeg": "eA==",
                        "window": 731, "pid": 904,
                        "origin_x": 0.0,
                        "origin_y": 0.0,
                        "logical_w": 1200.0,
                        "logical_h": 800.0,
                        "app": "Google Chrome",
                        "window_title": "Gmail",
                        "frontmost": true
                    }))
                } else {
                    Ok(json!({"ok": true}))
                }
            }
            fn progress(&self, _detail: String, _done: u32, _total: u32) {}
        }

        let client = Arc::new(MockModelClient::new(vec![vec![MockStep::Text(
            "CLICK 500 500\nTYPE hello@example.com\nASK_USER 邮件已填好，请确认是否发送\n".into(),
        )]]));
        let mut cfg = ModelConfig::direct("test", "fast", "");
        cfg.supports_vision = true;
        let service = observer(client.clone(), Some(&cfg), &cfg, MediaLimits::default(), None).unwrap();
        let sink = FakeSink { calls: Mutex::new(Vec::new()) };
        let out = service
            .run_task("给 hello 发邮件", Some("Google Chrome"), 5, &sink)
            .await
            .unwrap();
        assert!(out.summary.contains("等待用户确认"));
        let calls = sink.calls.lock().unwrap();
        // focus + frame + click_at + type
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[0]["action"], "focus");
        assert_eq!(calls[1]["op"], "frame");
        assert_eq!(calls[2]["action"], "click_at");
        assert_eq!(calls[2]["x"], 600.0);
        assert_eq!(calls[2]["y"], 400.0);
        assert_eq!(calls[3]["action"], "type");
        assert_eq!(calls[3]["text"], "hello@example.com");
        {
            for write in &calls[2..] {
                assert_eq!(write[if cfg!(windows) { "window" } else { "frame_window" }], 731);
                assert_eq!(write["frame_pid"], 904);
                assert_eq!(write["frame_bounds"], json!([0.0, 0.0, 1200.0, 800.0]));
            }
        }
        // 模型只看到 2 条消息（system + 当前 1 帧），不背历史。
        assert_eq!(client.seen.lock().unwrap()[0].len(), 2);
    }

    #[test]
    fn reject_ambiguous_pointer_commands() {
        for bad in ["CLICK NaN 30", "CLICK -1 3", "CLICK 1 bad 3", "HOVER 4 5 6",
                    "SCROLL 1 2", "SCROLL 1001 4 100", "SCROLL inf"] {
            assert!(parse_stream_action(bad).is_none(), "{bad}");
        }
    }

    #[tokio::test]
    async fn stream_completion_requires_clean_output_and_post_action_evidence() {
        struct Sink(std::sync::Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl DesktopActionSink for Sink {
            async fn exec(&self, p: Value) -> Result<Value, String> {
                let mut seen = self.0.lock().unwrap();
                if seen.last().map(String::as_str) == Some("open") {
                    assert!(p.get("app").is_none());
                }
                seen.push(p["action"].as_str().or_else(|| p["op"].as_str()).unwrap().into());
                Ok(json!({"jpeg":"eA==","app":"demo","logical_w":1000,"logical_h":1000,"frontmost":true}))
            }
            fn progress(&self, _: String, _: u32, _: u32) {}
        }
        let text = |s: &str| MockStep::Text(s.into());
        for (rounds, status, calls) in [
            (vec![vec![text("CLICK 100 100\nDONE fake")],vec![text("BLOCKED still loading")]],
                DesktopStatus::Blocked, vec!["frame","click_at","frame"]),
            (vec![vec![text("OPEN https://example.org\nTYPE stale\n")], vec![text("DONE opened")]],
                DesktopStatus::Completed, vec!["focus","frame","open","frame"]),
            (vec![vec![text("CLICK NaN 42\nTYPE stale\nDONE fake\n")]],
                DesktopStatus::BudgetExhausted, vec!["frame"]),
            (vec![vec![text("DONE verified")]], DesktopStatus::Completed, vec!["frame"]),
            (vec![vec![text("TYPE partial"),MockStep::Truncated]], DesktopStatus::Blocked, vec!["frame"]),
            (vec![vec![text("KEY Ctrl+Enter\n")]], DesktopStatus::NeedsInput, vec!["frame"]),
            (vec![vec![text("CLICK 5 6\nDONE fake\n")]], DesktopStatus::BudgetExhausted, vec!["frame","click_at"]),
        ] {
            let mut cfg = ModelConfig::direct("test","fast","");
            cfg.supports_vision = true;
            let limit = rounds.len() as u32;
            let service = observer(Arc::new(MockModelClient::new(rounds)),Some(&cfg),&cfg,MediaLimits::default(),None).unwrap();
            let sink = Sink(Default::default());
            let initial = if calls.contains(&"open") { Some("demo") } else { None };
            let out = service.run_task("inspect",initial,limit,&sink).await.unwrap();
            assert_eq!(out.desktop_status,status);
            assert_eq!(*sink.0.lock().unwrap(),calls);
        }
    }

    #[test]
    fn extract_goal_url_handles_punctuation() {
        assert_eq!(
            extract_goal_url("打开 Chrome 访问 https://mail.google.com/mail/u/0/#inbox）。"),
            Some("https://mail.google.com/mail/u/0/#inbox")
        );
        assert_eq!(extract_goal_url("check notes"), None);
    }
}

fn extract_goal_url(goal: &str) -> Option<&str> {
    let start = goal.find("https://").or_else(|| goal.find("http://"))?;
    let rest = &goal[start..];
    let end = rest
        .find(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    ')' | '）' | ']' | '】' | '>' | '"' | '\'' | '，' | '。' | ',' | '；' | ';' | '、' | '`'
                )
        })
        .unwrap_or(rest.len());
    let url = rest[..end].trim();
    (url.len() > "https://x".len()).then_some(url)
}
