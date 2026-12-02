//! 画像归纳作业本体：达阈判定 → 取材料 → 1 次模型调用 → 解析/校验/定车道 → 落库 → 审计。
//!
//! 设计依据 `docs/design/memory-usability-arch.md` §2。纯规则（材料归一、prompt、解析、
//! 证据校验、车道判定、幂等键）全部复用 [`laji_memory`]，本模块只负责编排与 IO 边界：
//!
//! - **可测**：模型调用是注入的闭包（[`ModelCaller`]），候选队列与记忆存储是 port trait，
//!   测试里用假模型 + 内存队列，不连网、不碰 SQLite；
//! - **降级**：模型不可用/输出非法 → 退回规则式 [`laji_memory::plan_profile`]；写候选表失败 →
//!   整批回滚且**不推进水位**；单条升格失败 → 该条降为 `queue`。任何一条都不让 Run 失败；
//! - **不发正文**：材料只由「已终结会话的摘要行 + 用户 remember 的事实」构成，与批次 D
//!   [`laji_memory::build_material`] 的口径一致，会话正文与 `outcome_excerpt` 永不进入 prompt；
//! - **不写 pinned**：升格走 [`laji_memory::write_intent`]，权重 [`laji_memory::AUTO_PROMOTE_WEIGHT`]
//!   （0.75，非 pinned）。
//!
//! daemon ticker 与水位持久化留到接线轮：本模块只**产出**下一份水位（[`InductionOutcome::watermark`]），
//! 由调用方决定何时写回。

use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use futures::StreamExt;
use laji_core::memory_ops_log::{append_memory_ops_ctx, MemoryOpsContext};
use laji_core::{
    AgentResult, ChatMessage, MemorySection, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest,
    ModelChunk, ModelClient, ModelConfig,
};
use laji_memory::{
    build_material, classify, induction_prompt, parse_candidates, plan_profile, vet_candidates,
    write_intent, InducedCandidate, InductionKind, InductionMaterial, InductionScope,
    InductionThresholds, Lane, MaterialOutcome, MemoryPolicy, ProfileVerdict, RememberedFactInput,
    SessionSummaryInput, WriteIntent,
};
use serde_json::{json, Value};

/// 一天的毫秒数（水位按 UTC 日桶重置 `runs_today`）。
const DAY_MS: i64 = 86_400_000;

/// 归纳产物的可辨别标记：写进 [`MemoryWriteRequest::tool_name`]，与用户 remember / extract 区分。
pub const INDUCTION_WRITER: &str = "memory_induction";

/// `MemorySection::induction_*` 的运行时快照（本模块不读配置文件）。
#[derive(Debug, Clone, PartialEq)]
pub struct InductionConfig {
    pub enabled: bool,
    pub interval_hours: u32,
    pub min_sessions: u32,
    pub daily_max_runs: u32,
    pub auto_promote_min_confidence: f64,
    pub max_input_chars: usize,
    pub timeout_secs: u64,
    /// 空 = 取 daemon 默认轻量模型；本模块只用它做审计记录。
    pub model: String,
}

impl Default for InductionConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_hours: 24,
            min_sessions: 5,
            daily_max_runs: 1,
            auto_promote_min_confidence: 0.85,
            max_input_chars: 12_000,
            timeout_secs: 60,
            model: String::new(),
        }
    }
}

impl InductionConfig {
    /// 从 `config.toml [memory]` 取数；阈值下限一律夹到 1，避免 0 变成「每次都触发」。
    pub fn from_section(section: &MemorySection) -> Self {
        Self {
            enabled: section.induction_enabled,
            interval_hours: section.induction_interval_hours,
            min_sessions: section.induction_min_sessions.max(1),
            daily_max_runs: section.induction_daily_max_runs.max(1),
            auto_promote_min_confidence: f64::from(section.induction_auto_promote_min_confidence),
            max_input_chars: section.induction_max_input_chars.max(1),
            timeout_secs: section.induction_timeout_secs.max(1),
            model: section.induction_model.clone(),
        }
    }

    /// 交给批次 D 的阈值：只覆盖本作业关心的三项，其余保留批次 D 默认。
    pub fn thresholds(&self) -> InductionThresholds {
        InductionThresholds {
            min_sessions: self.min_sessions.max(1) as usize,
            max_input_chars: self.max_input_chars.max(1),
            auto_promote_min_confidence: self.auto_promote_min_confidence,
            ..InductionThresholds::default()
        }
    }

    /// 间隔毫秒数。
    pub fn interval_ms(&self) -> i64 {
        i64::from(self.interval_hours) * 3_600_000
    }
}

/// 归纳水位：上次作业时间 + 当日已跑次数。持久化由调用方负责。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct InductionWatermark {
    /// 上次**成功**作业的时间戳（ms）；0 = 从未跑过，视为到期。
    pub last_run_ms: i64,
    /// 当日（UTC 日桶）已跑次数。
    pub runs_today: u32,
    /// 当日日桶起点（ms）；0 = 尚未建立日桶。
    pub day_start_ms: i64,
}

/// UTC 日桶起点。
pub fn day_bucket(ms: i64) -> i64 {
    ms.div_euclid(DAY_MS) * DAY_MS
}

impl InductionWatermark {
    /// 推进水位：跨日则重置计数，否则累加。
    pub fn advance(&self, now_ms: i64) -> Self {
        let bucket = day_bucket(now_ms);
        let runs_today = if bucket == self.day_start_ms {
            self.runs_today.saturating_add(1)
        } else {
            1
        };
        Self {
            last_run_ms: now_ms,
            runs_today,
            day_start_ms: bucket,
        }
    }
}

/// 未触发的原因。三种都**不调模型**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InductionSkip {
    /// `induction_enabled = false`。
    Disabled,
    /// 未到 `induction_interval_hours`。
    IntervalNotElapsed,
    /// 终态会话数未满 `induction_min_sessions`。
    NotEnoughSessions,
    /// 已达 `induction_daily_max_runs`。
    DailyCapReached,
}

impl InductionSkip {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Disabled => "induction_disabled",
            Self::IntervalNotElapsed => "interval_not_elapsed",
            Self::NotEnoughSessions => "not_enough_sessions",
            Self::DailyCapReached => "daily_cap_reached",
        }
    }
}

/// 达阈判定（纯函数，便于单测）：任一条件不满足即返回未触发原因。
///
/// 顺序固定：开关 → 间隔 → 会话数 → 当日封顶。**本函数不触碰模型与存储**，
/// 因此「不调模型」由调用方在拿到 `Err` 后直接早退保证。
pub fn due_decision(
    config: &InductionConfig,
    watermark: &InductionWatermark,
    terminal_sessions: usize,
    now_ms: i64,
) -> Result<(), InductionSkip> {
    if !config.enabled {
        return Err(InductionSkip::Disabled);
    }
    let elapsed = now_ms.saturating_sub(watermark.last_run_ms);
    if watermark.last_run_ms > 0 && elapsed < config.interval_ms() {
        return Err(InductionSkip::IntervalNotElapsed);
    }
    if terminal_sessions < config.min_sessions as usize {
        return Err(InductionSkip::NotEnoughSessions);
    }
    if watermark.day_start_ms > 0
        && day_bucket(now_ms) == watermark.day_start_ms
        && watermark.runs_today >= config.daily_max_runs
    {
        return Err(InductionSkip::DailyCapReached);
    }
    Ok(())
}

/// 一条候选的证据：模型引用的 session id + 该 session 在台账里的摘要行。
///
/// 落到 `memory_profile_candidates.evidence_json`；`session_id` 必须是真实会话，
/// 由 [`vet_candidates`] 在解析阶段校验过（幻觉证据不会走到这里）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CandidateEvidence {
    pub session_id: String,
    pub summary_line: String,
}

/// 候选队列行的形状与 `laji-store` 的 `memory_profile_candidates` 行一致；
/// `laji-store` 只是本 crate 的 dev-dependency，故用抽象行型 + port trait 隔离。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CandidateRow {
    pub id: i64,
    pub candidate_key: String,
    pub namespace: String,
    pub content: String,
    pub kind: String,
    pub scope: String,
    pub confidence: f64,
    /// `llm` = 模型归纳，`rule` = 规则式降级产物。
    pub source: String,
    pub lane: String,
    pub status: String,
    pub rationale: Option<String>,
    /// 证据条目；空 = 规则式产物（规则式候选没有模型引用）。
    pub evidence: Vec<CandidateEvidence>,
    pub evidence_count: i64,
    pub seen_count: i64,
    pub source_session_id: Option<String>,
    pub promoted_entry_id: Option<String>,
    pub reject_reason: Option<String>,
    pub induction_run_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// 候选队列访问器（`laji-store` 四个方法的 port 形态）。
pub trait InductionQueue: Send + Sync {
    /// 幂等写入/自增（对应 `insert_or_bump_candidate`），返回候选行 id。
    fn upsert_candidate(&self, row: &CandidateRow) -> AgentResult<i64>;

    /// 裁决候选（对应 `decide_candidate`）：写 status / promoted_entry_id / reject_reason。
    fn decide_candidate(
        &self,
        id: i64,
        status: &str,
        promoted_entry_id: Option<&str>,
        reject_reason: Option<&str>,
        now_ms: i64,
    ) -> AgentResult<bool> {
        let _ = (id, status, promoted_entry_id, reject_reason, now_ms);
        Ok(false)
    }

    /// 读队列（对应 `list_candidates`）；本作业不需要它，接线与运维侧使用。
    fn list_candidates(
        &self,
        namespace: Option<&str>,
        status: &str,
        limit: usize,
    ) -> AgentResult<Vec<CandidateRow>> {
        let _ = (namespace, status, limit);
        Ok(Vec::new())
    }

    /// 整批回滚已写入的候选行（按 id）。默认 no-op：不支持事务的后端可忽略。
    fn rollback_candidates(&self, ids: &[i64]) -> AgentResult<()> {
        let _ = ids;
        Ok(())
    }

    /// 整批写入：任一条失败即回滚已写入部分并返回错误，调用方据此**不推进水位**。
    fn upsert_candidates(&self, rows: &[CandidateRow]) -> AgentResult<Vec<i64>> {
        let mut ids: Vec<i64> = Vec::with_capacity(rows.len());
        for row in rows {
            match self.upsert_candidate(row) {
                Ok(id) => ids.push(id),
                Err(err) => {
                    let _ = self.rollback_candidates(&ids);
                    return Err(err);
                }
            }
        }
        Ok(ids)
    }
}

/// 注入的模型调用点：拿 prompt，回 JSON 文本。
pub type ModelFuture = BoxFuture<'static, AgentResult<String>>;

/// 假模型、真模型都实现为 `Box<ModelCaller>`；本模块不关心它背后是谁。
pub type ModelCaller = dyn Fn(String) -> ModelFuture + Send + Sync;

/// 「无模型 / 规则式降级」调用点：LLM 关闭或模型不可用时由调用方注入此 caller。
///
/// 恒定返回空串，让 [`run_induction_once`] 的解析阶段失败并**显式**落入规则式分支
/// （`source = "rule"` → `rule_fallback_candidates`），不产生任何模型流量。
pub fn no_model_caller() -> Box<ModelCaller> {
    Box::new(|_prompt: String| -> ModelFuture { Box::pin(async move { Ok(String::new()) }) })
}

/// 归纳调用的固定系统提示：角色 + 输出形态，schema 细节由 [`induction_prompt`] 在 user 侧给出。
const INDUCTION_SYSTEM: &str = "You are a long-term memory induction engine. Answer with the JSON \
object the user asks for: no prose, no markdown fences.";

/// **真实模型调用点**：无工具、低温的单轮补全，累积文本增量后整段返回。
///
/// 与 Run 主环路完全无关：不带工具、不写历史、不重试——失败由调用方降级到规则式候选
/// （`source = "rule"`），不影响任何 Run。`max_output_tokens` 为 0 时兜底一个小上限，
/// 避免厂商默认值浪费预算；归纳输出本来就只有一个 JSON 数组。
pub fn model_caller(client: Arc<dyn ModelClient>, config: ModelConfig) -> Box<ModelCaller> {
    let mut config = config;
    if config.max_output_tokens == 0 {
        config.max_output_tokens = 1_024;
    }
    config.temperature = Some(0.0);
    config.require_tool_call = false;
    Box::new(move |prompt: String| {
        let client = client.clone();
        let config = config.clone();
        Box::pin(async move {
            let messages = vec![
                ChatMessage::system(INDUCTION_SYSTEM),
                ChatMessage::user(prompt),
            ];
            let mut stream = client.chat_stream(&messages, &[], &config).await?;
            let mut text = String::new();
            while let Some(chunk) = stream.next().await {
                match chunk? {
                    ModelChunk::TextDelta(delta) => text.push_str(&delta),
                    ModelChunk::Done { .. } => break,
                    _ => {}
                }
            }
            Ok(text)
        })
    })
}

/// 审计上下文（跨 `spawn` 用 owned 值，借用只在 [`MemoryOpsContext`] 构造处短暂发生）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InductionAuditContext {
    pub session_id: String,
    pub run_id: String,
    pub workspace_key: String,
    pub turn: Option<u32>,
}

impl InductionAuditContext {
    pub fn new(
        session_id: impl Into<String>,
        run_id: impl Into<String>,
        workspace_key: impl Into<String>,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            run_id: run_id.into(),
            workspace_key: workspace_key.into(),
            turn: None,
        }
    }
}

/// 一次作业的全部依赖。所有字段都是借用：作业本身不持有任何 `Arc`。
pub struct InductionDeps<'a> {
    /// 结构化记忆（升格写入、降级路径读活跃条目）。
    pub memory: &'a dyn MemoryStore,
    /// 候选队列。
    pub queue: &'a dyn InductionQueue,
    /// 记忆策略快照（写入门控开关、规则式降级上限）。
    pub policy: &'a MemoryPolicy,
    /// 归纳配置快照。
    pub config: &'a InductionConfig,
    /// 上次水位（作业结束后由调用方写回 `outcome.watermark`）。
    pub watermark: &'a InductionWatermark,
    /// 工作区 canonical id。
    pub workspace_id: &'a str,
    /// 已终结会话的摘要（**不得**包含会话正文或 outcome 片段）。
    pub sessions: &'a [SessionSummaryInput],
    /// 用户 `remember` 的事实。
    pub facts: &'a [RememberedFactInput],
    /// 注入的模型调用。
    pub call_model: &'a ModelCaller,
    /// 审计上下文。
    pub audit: &'a InductionAuditContext,
}

/// 三路车道的落库计数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LaneCounts {
    pub auto_promote: usize,
    pub tentative: usize,
    pub queue: usize,
}

/// 升格成功的条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotedEntry {
    pub entry_id: String,
    pub candidate_id: Option<i64>,
    pub content: String,
}

/// 一次作业的结果。`skipped` 非空表示未触发：模型与存储都没被碰。
#[derive(Debug, Clone, PartialEq)]
pub struct InductionOutcome {
    /// 是否真的跑了作业（材料充足且拿到模型输出或成功降级）。
    pub ran: bool,
    pub skip: Option<InductionSkip>,
    /// 实际喂给模型的材料行数与字符数（审计口径，非 prompt 全长）。
    pub material_lines: usize,
    pub material_chars: usize,
    /// 模型调用次数（未触发恒为 0；降级到规则路径后仍为 1）。
    pub model_calls: usize,
    /// 降级 / 部分失败的原因（存活路径不阻断 Run）。
    pub degraded: Option<String>,
    pub lanes: LaneCounts,
    pub promoted: Vec<PromotedEntry>,
    /// 进入候选队列的行 id（`tentative` + `queue` + 升格失败降级的）。
    pub queued_candidate_ids: Vec<i64>,
    /// 被拒候选的理由（`unknown_evidence_session` 等）。
    pub rejected_notes: Vec<String>,
    /// 下一份水位；`advance_watermark = false` 时必须原样丢弃。
    pub watermark: InductionWatermark,
    pub advance_watermark: bool,
}

impl InductionOutcome {
    fn skipped(reason: InductionSkip, watermark: &InductionWatermark) -> Self {
        Self {
            ran: false,
            skip: Some(reason),
            material_lines: 0,
            material_chars: 0,
            model_calls: 0,
            degraded: None,
            lanes: LaneCounts::default(),
            promoted: Vec::new(),
            queued_candidate_ids: Vec::new(),
            rejected_notes: Vec::new(),
            watermark: *watermark,
            advance_watermark: false,
        }
    }
}

/// 执行一次归纳作业。**任何失败都不返回 `Err`**：降级信息在 [`InductionOutcome::degraded`]，
/// 只有「真的不该跑」才走 `skip` 早退（此时模型与存储都没被碰）。
pub async fn run_induction_once(
    deps: &InductionDeps<'_>,
    now_ms: i64,
) -> AgentResult<InductionOutcome> {
    let thresholds = deps.config.thresholds();
    let known_sessions = terminal_session_ids(deps.sessions);

    if let Err(skip) = due_decision(deps.config, deps.watermark, known_sessions.len(), now_ms) {
        return Ok(InductionOutcome::skipped(skip, deps.watermark));
    }

    let material = match build_material(deps.workspace_id, deps.sessions, deps.facts, &thresholds) {
        MaterialOutcome::Ready(material) => material,
        MaterialOutcome::Insufficient { sessions, required } => {
            audit(
                deps,
                json!({
                    "phase": "material",
                    "now_ms": now_ms,
                    "skip": InductionSkip::NotEnoughSessions.reason(),
                    "sessions": sessions,
                    "required": required,
                }),
            );
            return Ok(InductionOutcome::skipped(
                InductionSkip::NotEnoughSessions,
                deps.watermark,
            ));
        }
    };

    // 一次模型调用（带超时）。模型不可用/超时 → 降级，不阻断作业。
    let mut model_calls = 0usize;
    let mut model_output: Option<String> = None;
    let mut model_error: Option<String> = None;
    let prompt = induction_prompt(&material, &thresholds);
    let timeout_secs = deps.config.timeout_secs.max(1);
    match tokio::time::timeout(Duration::from_secs(timeout_secs), (deps.call_model)(prompt)).await {
        Ok(Ok(text)) => {
            model_calls += 1;
            model_output = Some(text);
        }
        Ok(Err(err)) => {
            model_calls += 1;
            model_error = Some(format!("model_error: {err}"));
        }
        Err(_elapsed) => {
            model_calls += 1;
            model_error = Some(format!("model_timeout: {timeout_secs}s"));
        }
    }

    // 解析 + 证据校验（真实 session 台账）。解析失败 → 规则式降级。
    let mut source = "llm";
    let mut degraded = model_error.clone();
    let mut rejected_notes: Vec<String> = Vec::new();
    let mut candidates: Vec<InducedCandidate> = Vec::new();
    match model_output {
        Some(text) => match parse_candidates(&text) {
            Ok(outcome) => {
                let vetted = vet_candidates(outcome, &known_sessions, &thresholds);
                rejected_notes = vetted.rejection_notes();
                candidates = vetted.into_candidates();
            }
            Err(err) => {
                source = "rule";
                degraded = Some(format!("parse_failed: {}", err.reason()));
            }
        },
        None => source = "rule",
    }

    if source == "rule" {
        match rule_fallback_candidates(deps) {
            Ok(rule_candidates) => candidates = rule_candidates,
            Err(err) => {
                degraded = Some(match degraded {
                    Some(note) => format!("{note}; rule_fallback_failed: {err}"),
                    None => format!("rule_fallback_failed: {err}"),
                });
            }
        }
    }

    let mut rows: Vec<CandidateRow> = Vec::with_capacity(candidates.len());
    let mut lanes = LaneCounts::default();
    let mut promoted: Vec<PromotedEntry> = Vec::new();

    for candidate in candidates {
        let mut lane = classify(
            &candidate,
            deps.policy.write_gate.allow_inferred,
            &thresholds,
        );
        // 自动升格写的是 `__global__`（影响**所有**项目），因此必须与
        // `[memory].profile_enabled` 同一道门：未显式开启画像归纳时降为排队，等用户确认。
        let profile_gated = lane == Lane::AutoPromote && !deps.policy.profile_enabled;
        if profile_gated {
            lane = Lane::Queue;
        }
        let intent = write_intent(&candidate, deps.workspace_id, lane);
        let mut row = candidate_row(&candidate, &intent, deps, now_ms, source);
        if profile_gated {
            row.reject_reason = Some("profile_disabled".to_string());
        }
        match lane {
            Lane::AutoPromote => match promote(deps, &candidate, &intent) {
                Ok(entry_id) => {
                    row.status = "accepted".to_string();
                    row.promoted_entry_id = Some(entry_id.clone());
                    lanes.auto_promote += 1;
                    promoted.push(PromotedEntry {
                        entry_id,
                        candidate_id: None,
                        content: row.content.clone(),
                    });
                }
                Err(note) => degrade_row(&mut row, &mut lanes, note),
            },
            Lane::Tentative => {
                lanes.tentative += 1;
            }
            Lane::Queue => {
                lanes.queue += 1;
            }
        }
        rows.push(row);
    }

    // 落库：整批写候选表；失败则整批回滚且**不推进水位**。
    let queue_ids = match deps.queue.upsert_candidates(&rows) {
        Ok(ids) => ids,
        Err(err) => {
            let outcome = InductionOutcome {
                ran: true,
                skip: None,
                material_lines: material.lines.len(),
                material_chars: material.char_count,
                model_calls,
                degraded: Some(format!("candidate_write_failed: {err}")),
                lanes,
                promoted,
                queued_candidate_ids: Vec::new(),
                rejected_notes,
                watermark: *deps.watermark,
                advance_watermark: false,
            };
            audit_run(deps, now_ms, &outcome, source, &material);
            return Ok(outcome);
        }
    };

    // 升格成功的候选：把条目 id 与裁决写回候选行（对应 `decide_candidate`）。
    for (index, id) in queue_ids.iter().enumerate() {
        let Some(row) = rows.get(index) else { continue };
        if row.status != "accepted" {
            continue;
        }
        let Some(entry_id) = row.promoted_entry_id.as_deref() else {
            continue;
        };
        if let Err(err) = deps
            .queue
            .decide_candidate(*id, "accepted", Some(entry_id), None, now_ms)
        {
            degraded = Some(match degraded {
                Some(note) => format!("{note}; decide_failed: {err}"),
                None => format!("decide_failed: {err}"),
            });
        }
    }
    for entry in promoted.iter_mut() {
        entry.candidate_id = rows
            .iter()
            .position(|row| row.promoted_entry_id.as_deref() == Some(entry.entry_id.as_str()))
            .and_then(|index| queue_ids.get(index).copied());
    }

    let outcome = InductionOutcome {
        ran: true,
        skip: None,
        material_lines: material.lines.len(),
        material_chars: material.char_count,
        model_calls,
        degraded,
        lanes,
        promoted,
        queued_candidate_ids: queue_ids,
        rejected_notes,
        watermark: deps.watermark.advance(now_ms),
        advance_watermark: true,
    };
    audit_run(deps, now_ms, &outcome, source, &material);
    Ok(outcome)
}

/// 可供证据校验引用的真实会话台账（去空、去重前保留顺序）。
fn terminal_session_ids(sessions: &[SessionSummaryInput]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for session in sessions {
        let id = session.session_id.trim();
        if !id.is_empty() && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

/// 降级路径：规则式 [`laji_memory::plan_profile`] 的升格清单转成候选。
///
/// 不另造规则：`kind = other` / `scope = global`（判定器只放行跨项目偏好），`source = "rule"`。
fn rule_fallback_candidates(deps: &InductionDeps<'_>) -> AgentResult<Vec<InducedCandidate>> {
    let entries = deps.memory.list_active(deps.workspace_id)?;
    let plan = plan_profile(&entries, deps.policy.profile_max_entries.max(1));
    Ok(plan
        .items
        .iter()
        .filter(|item| item.verdict == ProfileVerdict::Promote)
        .map(|item| InducedCandidate {
            content: item.entry.content.clone(),
            kind: InductionKind::Other,
            scope: InductionScope::Global,
            confidence: f64::from(item.entry.confidence),
            rationale: format!("rule: {}", item.reason),
            evidence: Vec::new(),
        })
        .collect())
}

/// 升格：调既有 [`MemoryStore::write`]。
///
/// `user_confirmed_inferred = true` 是必要的：写入门控默认拒绝 `Inferred`，而升格车道已经
/// 由「证据会话 ≥ `min_evidence_sessions` + 置信度 ≥ `auto_promote_min_confidence`」背书。
/// 权重用 [`laji_memory::write_intent`] 给的 0.75（**非 pinned**），来源靠 `tool_name` 可辨。
fn promote(
    deps: &InductionDeps<'_>,
    candidate: &InducedCandidate,
    intent: &WriteIntent,
) -> Result<String, String> {
    let req = MemoryWriteRequest {
        workspace_id: intent.namespace.clone(),
        content: candidate.content.trim().to_string(),
        source: intent.source,
        confidence: Some(intent.weight as f32),
        tool_name: Some(INDUCTION_WRITER.to_string()),
        tool_call_id: None,
        user_confirmed_inferred: true,
    };
    match deps.memory.write(&req) {
        Ok(MemoryWriteOutcome::Appended { id }) => Ok(id),
        Ok(MemoryWriteOutcome::Duplicate { existing_id }) => Ok(existing_id),
        Ok(MemoryWriteOutcome::Rejected { reason }) => Err(format!("promote_rejected: {reason}")),
        Ok(MemoryWriteOutcome::Conflict {
            existing_id,
            reason,
        }) => Err(format!("promote_conflict({existing_id}): {reason}")),
        // 挂起 = 与已有条目相似，靠候选行自己降回排队；与拒绝区分开是因为
        // `reject_reason` 要能告诉人「不是内容不合规，而是需要一条 supersede」。
        Ok(MemoryWriteOutcome::Deferred { reason }) => Err(format!("promote_deferred: {reason}")),
        Err(err) => Err(format!("promote_error: {err}")),
    }
}

/// 升格失败：该条降为 `queue`，理由留在候选行上。
fn degrade_row(row: &mut CandidateRow, lanes: &mut LaneCounts, note: String) {
    row.lane = Lane::Queue.as_str().to_string();
    row.status = "pending".to_string();
    row.promoted_entry_id = None;
    row.reject_reason = Some(note);
    lanes.queue += 1;
}

/// 候选证据：模型给的 session id 与本次材料里该 session 的摘要行配对。
///
/// 只认台账里存在的 session（`deps.sessions` 就是台账），引不到的 id 直接丢弃——
/// 队列里不留「指向不存在会话」的伪造证据。
fn candidate_evidence(
    candidate: &InducedCandidate,
    deps: &InductionDeps<'_>,
) -> Vec<CandidateEvidence> {
    let mut out: Vec<CandidateEvidence> = Vec::new();
    for id in &candidate.evidence {
        let id = id.trim();
        if id.is_empty() || out.iter().any(|seen| seen.session_id == id) {
            continue;
        }
        let Some(session) = deps.sessions.iter().find(|s| s.session_id.trim() == id) else {
            continue;
        };
        out.push(CandidateEvidence {
            session_id: id.to_string(),
            summary_line: session.digest_line.trim().to_string(),
        });
    }
    out
}

fn candidate_row(
    candidate: &InducedCandidate,
    intent: &WriteIntent,
    deps: &InductionDeps<'_>,
    now_ms: i64,
    source: &str,
) -> CandidateRow {
    let rationale = candidate.rationale.trim();
    CandidateRow {
        id: 0,
        candidate_key: intent.candidate_key.clone(),
        namespace: intent.namespace.clone(),
        content: candidate.content.trim().to_string(),
        kind: candidate.kind.as_str().to_string(),
        scope: candidate.scope.as_str().to_string(),
        confidence: candidate.confidence,
        source: source.to_string(),
        lane: intent.lane.as_str().to_string(),
        status: intent.status.to_string(),
        rationale: if rationale.is_empty() {
            None
        } else {
            Some(rationale.to_string())
        },
        evidence: candidate_evidence(candidate, deps),
        evidence_count: candidate.evidence_count() as i64,
        seen_count: 0,
        source_session_id: candidate
            .evidence
            .iter()
            .map(|id| id.trim().to_string())
            .find(|id| !id.is_empty()),
        promoted_entry_id: None,
        reject_reason: None,
        induction_run_id: Some(deps.audit.run_id.clone()),
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    }
}

/// 审计：带上真实 session/run 上下文（跨 spawn 用 owned 值）。
fn audit(deps: &InductionDeps<'_>, detail: Value) {
    let ctx = MemoryOpsContext {
        session_id: &deps.audit.session_id,
        run_id: Some(&deps.audit.run_id),
        workspace_key: &deps.audit.workspace_key,
        turn: deps.audit.turn,
    };
    append_memory_ops_ctx("memory_induction", detail, Some(&ctx));
}

/// 记录本次实际喂给模型的材料行数/字符数、车道分布与被拒理由。
fn audit_run(
    deps: &InductionDeps<'_>,
    now_ms: i64,
    outcome: &InductionOutcome,
    source: &str,
    material: &InductionMaterial,
) {
    audit(
        deps,
        json!({
            "phase": "run",
            "now_ms": now_ms,
            "workspace_id": deps.workspace_id,
            "model": &deps.config.model,
            "source": source,
            "model_calls": outcome.model_calls,
            "degraded": &outcome.degraded,
            "material_lines": outcome.material_lines,
            "material_chars": outcome.material_chars,
            "material_sessions": material.session_count,
            "material_facts": material.fact_count,
            "material_truncated": material.truncated,
            "dropped_noise": material.dropped_noise,
            "lanes": {
                "auto_promote": outcome.lanes.auto_promote,
                "tentative": outcome.lanes.tentative,
                "queue": outcome.lanes.queue,
            },
            "promoted_entry_ids": outcome.promoted.iter().map(|p| p.entry_id.clone()).collect::<Vec<String>>(),
            "queued_candidate_ids": &outcome.queued_candidate_ids,
            "rejected": &outcome.rejected_notes,
            "advance_watermark": outcome.advance_watermark,
        }),
    );
}

// ---------------------------------------------------------------------------
// 空闲调度（idle scheduling）
// ---------------------------------------------------------------------------

/// 空闲调度的 tick 频度。**它只决定「多久看一眼」**，与「作业是否达标」的三个阈值
/// 旋钮（`interval_hours` / `min_sessions` / `daily_max_runs`）是两件事，不要混用。
/// 取 20 分钟：相对 24h 量级的达标间隔足够细，又不至于把 SQLite 读打满。
pub const IDLE_TICK: std::time::Duration = std::time::Duration::from_secs(20 * 60);

/// 单飞锁：进程内唯一，前一次作业没结束就跳过本 tick。
pub type SingleFlight = std::sync::Arc<tokio::sync::Mutex<()>>;

/// 建一把新的单飞锁。
pub fn single_flight() -> SingleFlight {
    std::sync::Arc::new(tokio::sync::Mutex::new(()))
}

/// try-lock 语义的单飞获取：返回 `None` = 上一次作业还在跑，本 tick 应当跳过。
pub fn try_acquire(flight: &SingleFlight) -> Option<tokio::sync::MutexGuard<'_, ()>> {
    flight.try_lock().ok()
}

/// 一次触发判定所需的观测量，由调用方从水位 / 会话表 / 日计数组装。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdleSample {
    /// 距上次归纳的毫秒数；**从未跑过**时传 `i64::MAX`（等价于「已到间隔」）。
    pub elapsed_ms: i64,
    /// 自上次归纳以来的已终结会话数。
    pub terminal_sessions: usize,
    /// 今日已跑次数（调用方负责按 UTC 日桶归零）。
    pub runs_today: u32,
}

/// 纯函数触发判定。判定顺序与 [`due_decision`] 一致：开关 → 间隔 → 会话数 → 当日封顶。
///
/// 与 [`due_decision`] 的区别：输入是**显式标量**（`elapsed_ms` / `terminal_sessions` /
/// `runs_today`）而非水位结构，便于在调度器里直接单测。
///
/// - [`InductionSkip::Disabled`]：`config.enabled == false`。
/// - [`InductionSkip::IntervalNotElapsed`]：`elapsed_ms < interval_ms()`。
/// - [`InductionSkip::NotEnoughSessions`]：`terminal_sessions < min_sessions`。
/// - [`InductionSkip::DailyCapReached`]：`runs_today >= daily_max_runs`。
pub fn should_run_now(config: &InductionConfig, sample: IdleSample) -> Result<(), InductionSkip> {
    if !config.enabled {
        return Err(InductionSkip::Disabled);
    }
    if sample.elapsed_ms < config.interval_ms() {
        return Err(InductionSkip::IntervalNotElapsed);
    }
    if sample.terminal_sessions < config.min_sessions as usize {
        return Err(InductionSkip::NotEnoughSessions);
    }
    if sample.runs_today >= config.daily_max_runs {
        return Err(InductionSkip::DailyCapReached);
    }
    Ok(())
}

/// 启动空闲调度（单飞 + 与 Run 避让）。开关关闭时**直接返回 `None`，不启动任何 ticker**。
///
/// `sample` 每 tick 采集一次观测量；`is_run_active` 实现「与 Run 避让」——该 workspace
/// 若有活跃 Run 则跳过本 tick（不与 Run 争 CPU / DB）。**降级说明**：调用方若拿不到活跃
/// Run 的查询能力（例如未接 `SessionStore`），传 `|_| false` 即退化为「照跑」。
///
/// `run_job` 是实际作业闭包（调用方在里面组装 [`InductionDeps`] 并调用
/// [`run_induction_once`]）；返回 `Err` 只记 warn，不阻断 ticker 存活。
pub fn spawn_idle<S, RA, J, Fut>(
    config: InductionConfig,
    tick: std::time::Duration,
    flight: SingleFlight,
    workspace_id: String,
    mut sample: S,
    is_run_active: RA,
    mut run_job: J,
) -> Option<tokio::task::JoinHandle<()>>
where
    S: FnMut() -> IdleSample + Send + 'static,
    RA: Fn(&str) -> bool + Send + 'static,
    J: FnMut() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = AgentResult<()>> + Send + 'static,
{
    if !config.enabled {
        return None;
    }
    let handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(tick);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            // 单飞：上一次作业未结束（拿不到锁）则跳过本 tick。
            let Some(_guard) = try_acquire(&flight) else {
                continue;
            };
            // 与 Run 避让：该 workspace 有活跃 Run 时本 tick 让路。
            if is_run_active(&workspace_id) {
                continue;
            }
            if should_run_now(&config, sample()).is_err() {
                continue;
            }
            if let Err(error) = run_job().await {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "idle induction tick failed; ticker stays alive"
                );
            }
        }
    });
    Some(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enabled_config() -> InductionConfig {
        InductionConfig {
            enabled: true,
            interval_hours: 24,
            min_sessions: 5,
            daily_max_runs: 1,
            ..InductionConfig::default()
        }
    }

    /// 25 小时前跑过、9 个终态会话、今日未跑：各项阈值都达标。
    fn due_sample() -> IdleSample {
        IdleSample {
            elapsed_ms: 25 * 60 * 60 * 1000,
            terminal_sessions: 9,
            runs_today: 0,
        }
    }

    async fn ok_job() -> AgentResult<()> {
        Ok(())
    }

    #[test]
    fn skip_disabled_by_switch() {
        let config = InductionConfig {
            enabled: false,
            ..enabled_config()
        };
        assert_eq!(
            should_run_now(&config, due_sample()),
            Err(InductionSkip::Disabled)
        );
    }

    #[test]
    fn skip_interval_not_elapsed() {
        let sample = IdleSample {
            elapsed_ms: 60_000,
            ..due_sample()
        };
        assert_eq!(
            should_run_now(&enabled_config(), sample),
            Err(InductionSkip::IntervalNotElapsed)
        );
    }

    #[test]
    fn skip_not_enough_sessions() {
        let sample = IdleSample {
            terminal_sessions: 2,
            ..due_sample()
        };
        assert_eq!(
            should_run_now(&enabled_config(), sample),
            Err(InductionSkip::NotEnoughSessions)
        );
    }

    #[test]
    fn skip_daily_cap_reached() {
        let sample = IdleSample {
            runs_today: 1,
            ..due_sample()
        };
        assert_eq!(
            should_run_now(&enabled_config(), sample),
            Err(InductionSkip::DailyCapReached)
        );
    }

    #[test]
    fn due_when_all_thresholds_met() {
        assert_eq!(should_run_now(&enabled_config(), due_sample()), Ok(()));
    }

    #[tokio::test]
    async fn spawn_idle_returns_none_when_disabled() {
        let disabled = InductionConfig {
            enabled: false,
            ..enabled_config()
        };
        let handle = spawn_idle(
            disabled,
            IDLE_TICK,
            single_flight(),
            "ws".to_string(),
            due_sample,
            |_ws: &str| false,
            ok_job,
        );
        assert!(handle.is_none(), "disabled must not start any ticker");
    }

    #[tokio::test]
    async fn spawn_idle_starts_ticker_when_enabled() {
        let handle = spawn_idle(
            enabled_config(),
            std::time::Duration::from_millis(5),
            single_flight(),
            "ws".to_string(),
            due_sample,
            |_ws: &str| false,
            ok_job,
        );
        let handle = handle.expect("enabled must start a ticker");
        handle.abort();
    }

    #[tokio::test]
    async fn single_flight_skips_while_previous_job_running() {
        let flight = single_flight();
        let guard = try_acquire(&flight).expect("first tick acquires the lock");
        assert!(
            try_acquire(&flight).is_none(),
            "a second tick must be skipped while the job is in flight"
        );
        drop(guard);
        assert!(
            try_acquire(&flight).is_some(),
            "the lock is free again once the job finished"
        );
    }
}

#[cfg(test)]
mod induction_gate_tests {
    use std::path::Path;
    use std::sync::Mutex;

    use async_trait::async_trait;
    use laji_core::{MemoryEntry, ModelConfig, ModelStream, SessionEpisodeCommit, ToolDefinition};

    use super::*;

    #[derive(Default)]
    struct FakeMemory {
        written: Mutex<Vec<(String, String)>>,
    }

    impl MemoryStore for FakeMemory {
        fn list_active(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(Vec::new())
        }

        fn list_for_workspace(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(Vec::new())
        }

        fn get(&self, _id: &str) -> AgentResult<Option<MemoryEntry>> {
            Ok(None)
        }

        fn write(&self, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
            let mut written = self.written.lock().unwrap();
            written.push((req.workspace_id.clone(), req.content.clone()));
            Ok(MemoryWriteOutcome::Appended {
                id: format!("e{}", written.len()),
            })
        }

        fn revoke(&self, _id: &str) -> AgentResult<bool> {
            Ok(false)
        }

        fn supersede(
            &self,
            _old_id: &str,
            _req: &MemoryWriteRequest,
        ) -> AgentResult<MemoryWriteOutcome> {
            Ok(MemoryWriteOutcome::Rejected {
                reason: "test: unsupported".into(),
            })
        }

        fn import_markdown_file(&self, _workspace_id: &str, _path: &Path) -> AgentResult<u32> {
            Ok(0)
        }

        fn export_markdown(&self, _workspace_id: &str, _path: &Path) -> AgentResult<()> {
            Ok(())
        }

        fn commit_session_episode(&self, _req: &SessionEpisodeCommit) -> AgentResult<bool> {
            Ok(true)
        }
    }

    #[derive(Default)]
    struct FakeQueue {
        rows: Mutex<Vec<CandidateRow>>,
    }

    impl InductionQueue for FakeQueue {
        fn upsert_candidate(&self, row: &CandidateRow) -> AgentResult<i64> {
            let mut rows = self.rows.lock().unwrap();
            rows.push(row.clone());
            Ok(rows.len() as i64)
        }
    }

    fn sessions() -> Vec<SessionSummaryInput> {
        (0..3)
            .map(|index| SessionSummaryInput {
                session_id: format!("s{index}"),
                digest_line: format!("会话 {index} (turns=3)"),
                status: Some("Completed".into()),
                files: vec!["crates/x.rs".into()],
                conclusion: None,
            })
            .collect()
    }

    /// `assistant_behavior` + 0.95 置信 + 3 条真证据 = 每个阈值都够得到 AutoPromote 车道。
    fn model_output() -> String {
        json!({
            "candidates": [{
                "content": "用户希望回答先给一句话结论，再补证据与取舍",
                "kind": "assistant_behavior",
                "scope": "global",
                "confidence": 0.95,
                "rationale": "三次会话都是这个要求",
                "evidence": ["s0", "s1", "s2"]
            }]
        })
        .to_string()
    }

    fn caller(output: String) -> Box<ModelCaller> {
        Box::new(move |_prompt: String| {
            let output = output.clone();
            Box::pin(async move { Ok(output) })
        })
    }

    async fn run_job(
        policy: MemoryPolicy,
    ) -> (InductionOutcome, Vec<CandidateRow>, Vec<(String, String)>) {
        let memory = FakeMemory::default();
        let queue = FakeQueue::default();
        let config = InductionConfig {
            enabled: true,
            min_sessions: 2,
            ..InductionConfig::default()
        };
        let watermark = InductionWatermark::default();
        let audit = InductionAuditContext::new("ws", "", "ws");
        let call_model = caller(model_output());
        let sessions = sessions();
        let deps = InductionDeps {
            memory: &memory,
            queue: &queue,
            policy: &policy,
            config: &config,
            watermark: &watermark,
            workspace_id: "ws",
            sessions: &sessions,
            facts: &[],
            call_model: call_model.as_ref(),
            audit: &audit,
        };
        let outcome = run_induction_once(&deps, 1_700_000_000_000).await.unwrap();
        let rows = queue.rows.lock().unwrap().clone();
        let written = memory.written.lock().unwrap().clone();
        (outcome, rows, written)
    }

    /// 自动升格写的是 `__global__`（影响所有项目），必须与 `[memory].profile_enabled` 同一道门。
    #[tokio::test]
    async fn auto_promote_is_gated_by_profile_enabled() {
        let (outcome, rows, written) = run_job(MemoryPolicy::default()).await;
        assert_eq!(outcome.lanes.auto_promote, 0, "未开 profile 不得写全局");
        assert!(written.is_empty());
        assert_eq!(outcome.lanes.queue, 1);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].lane, "queue");
        assert_eq!(rows[0].reject_reason.as_deref(), Some("profile_disabled"));
        assert_eq!(rows[0].evidence_count, 3, "证据会话数仍要落库");
    }

    #[tokio::test]
    async fn auto_promote_writes_global_when_profile_enabled() {
        let policy = MemoryPolicy {
            profile_enabled: true,
            ..MemoryPolicy::default()
        };
        let (outcome, rows, written) = run_job(policy).await;
        assert_eq!(outcome.lanes.auto_promote, 1);
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].0, laji_memory::GLOBAL_NAMESPACE);
        assert_eq!(rows[0].status, "accepted");
    }

    /// 队列里的证据必须是「真会话 + 真摘要行」，不能只有 id 没有内容。
    #[tokio::test]
    async fn candidate_evidence_pairs_session_with_digest_line() {
        let (_, rows, _) = run_job(MemoryPolicy::default()).await;
        assert_eq!(rows[0].evidence.len(), 3);
        assert_eq!(rows[0].evidence[0].session_id, "s0");
        assert_eq!(rows[0].evidence[0].summary_line, "会话 0 (turns=3)");
    }

    struct StubModel;

    #[async_trait]
    impl ModelClient for StubModel {
        async fn chat_stream(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolDefinition],
            _config: &ModelConfig,
        ) -> AgentResult<ModelStream> {
            Ok(Box::pin(futures::stream::iter(vec![
                Ok(ModelChunk::TextDelta("{\"cand".into())),
                Ok(ModelChunk::TextDelta("idates\":[]}".into())),
            ])))
        }
    }

    #[tokio::test]
    async fn model_caller_accumulates_text_deltas() {
        let caller = model_caller(
            Arc::new(StubModel),
            ModelConfig::direct("openai_compatible", "test", ""),
        );
        let text = caller("prompt".into()).await.unwrap();
        assert_eq!(text, "{\"candidates\":[]}");
    }
}
