//! 空闲记忆归纳作业的接线层（host）：把 `laji-runtime` 的作业本体接上真实依赖。
//!
//! 作业本体（达阈判定 / 材料 / prompt / 解析 / 车道 / 审计）在
//! `laji_runtime::memory_induction`，本模块只提供它拿不到的三样东西：
//!
//! 1. **候选队列**（[`SqliteInductionQueue`]）：桥到 `state.db` 的 `memory_profile_candidates`；
//! 2. **水位**：`memory_induction_watermark` 的读写（跨重启，否则每次重启都当「从未跑过」）；
//! 3. **输入采集与调度**：从 `workspace_session_summaries` / 记忆条目取材料，按工作区逐个跑。
//!
//! 材料口径由 `laji_memory::build_material` 决定：**只发已终结会话的摘要行与用户事实，
//! 永不发会话正文或 `outcome_excerpt`**（`docs/design/memory-usability-arch.md` §2）。
//!
//! 所有 SQLite 访问都走 [`laji_core::blocking::run_within`]：ticker 在 async 上下文里跑，
//! 直接 `lock()` 会把 worker 线程钉死（见 `laji_core::blocking` 模块文档）。

use std::sync::Arc;
use std::time::Duration;

use laji_core::blocking::run_within;
use laji_core::{
    AgentResult, MemorySource, MemoryStore, ModelClient, ModelConfig, SessionStore,
    WorkspaceSessionSummary,
};
use laji_memory::{MemoryPolicy, RememberedFactInput, SessionSummaryInput};
use laji_runtime::{
    day_bucket, model_caller, run_induction_once, should_run_now, single_flight, try_acquire,
    CandidateEvidence, CandidateRow, IdleSample, InductionAuditContext, InductionConfig,
    InductionDeps, InductionOutcome, InductionQueue, InductionWatermark, IDLE_TICK,
    INDUCTION_WRITER,
};
use laji_store::{Evidence, MemoryProfileCandidate, SqliteStore};
use tracing::{debug, info, warn};

/// 每个工作区一次取多少条会话摘要做材料（`laji-store` 的 list 上限就是 50）。
pub const MAX_MATERIAL_SESSIONS: u32 = 50;

/// 单次 tick 最多处理多少个工作区：大库上不让一次 tick 拖成分钟级。
const MAX_WORKSPACES_PER_TICK: usize = 8;

/// 采集 / 写回的墙钟上限。超时只降级本 tick（闭包仍在后台跑完），不阻断 ticker。
const BLOCKING_BUDGET: Duration = Duration::from_secs(30);

/// 候选队列适配器：`InductionQueue` → `state.db` 的 `memory_profile_candidates`。
///
/// 幂等键 `(candidate_key, status = 'pending')` 由 `laji-store` 的
/// [`SqliteStore::insert_or_bump_candidate`] 保证：同内容重跑只 `seen_count += 1` 并合并证据。
pub struct SqliteInductionQueue {
    store: Arc<SqliteStore>,
}

impl SqliteInductionQueue {
    pub fn new(store: Arc<SqliteStore>) -> Self {
        Self { store }
    }
}

impl InductionQueue for SqliteInductionQueue {
    fn upsert_candidate(&self, row: &CandidateRow) -> AgentResult<i64> {
        self.store
            .insert_or_bump_candidate(&to_store_candidate(row))
    }

    fn decide_candidate(
        &self,
        id: i64,
        status: &str,
        promoted_entry_id: Option<&str>,
        reject_reason: Option<&str>,
        now_ms: i64,
    ) -> AgentResult<bool> {
        self.store
            .decide_candidate(id, status, promoted_entry_id, reject_reason, now_ms)
    }

    fn list_candidates(
        &self,
        namespace: Option<&str>,
        status: &str,
        limit: usize,
    ) -> AgentResult<Vec<CandidateRow>> {
        Ok(self
            .store
            .list_candidates(namespace, status, limit)?
            .iter()
            .map(from_store_candidate)
            .collect())
    }

    fn rollback_candidates(&self, ids: &[i64]) -> AgentResult<()> {
        self.store.delete_candidates(ids)
    }
}

fn to_store_candidate(row: &CandidateRow) -> MemoryProfileCandidate {
    MemoryProfileCandidate {
        id: row.id,
        candidate_key: row.candidate_key.clone(),
        namespace: row.namespace.clone(),
        content: row.content.clone(),
        kind: row.kind.clone(),
        scope: row.scope.clone(),
        confidence: row.confidence,
        source: row.source.clone(),
        lane: row.lane.clone(),
        status: row.status.clone(),
        rationale: row.rationale.clone(),
        evidence: row
            .evidence
            .iter()
            .map(|item| Evidence {
                session_id: item.session_id.clone(),
                summary_line: item.summary_line.clone(),
                ts: row.created_at_ms,
            })
            .collect(),
        evidence_count: row.evidence_count,
        seen_count: row.seen_count,
        source_session_id: row.source_session_id.clone(),
        promoted_entry_id: row.promoted_entry_id.clone(),
        supersedes: None,
        reject_reason: row.reject_reason.clone(),
        induction_run_id: row.induction_run_id.clone(),
        created_at_ms: row.created_at_ms,
        updated_at_ms: row.updated_at_ms,
        decided_at_ms: None,
    }
}

fn from_store_candidate(row: &MemoryProfileCandidate) -> CandidateRow {
    CandidateRow {
        id: row.id,
        candidate_key: row.candidate_key.clone(),
        namespace: row.namespace.clone(),
        content: row.content.clone(),
        kind: row.kind.clone(),
        scope: row.scope.clone(),
        confidence: row.confidence,
        source: row.source.clone(),
        lane: row.lane.clone(),
        status: row.status.clone(),
        rationale: row.rationale.clone(),
        evidence: row
            .evidence
            .iter()
            .map(|item| CandidateEvidence {
                session_id: item.session_id.clone(),
                summary_line: item.summary_line.clone(),
            })
            .collect(),
        evidence_count: row.evidence_count,
        seen_count: row.seen_count,
        source_session_id: row.source_session_id.clone(),
        promoted_entry_id: row.promoted_entry_id.clone(),
        reject_reason: row.reject_reason.clone(),
        induction_run_id: row.induction_run_id.clone(),
        created_at_ms: row.created_at_ms,
        updated_at_ms: row.updated_at_ms,
    }
}

// ---------------------------------------------------------------------------
// 材料采集
// ---------------------------------------------------------------------------

/// 已终结会话摘要 → 归纳材料输入。
///
/// `conclusion` 只带**结论句**（`session_digest` 已收敛成整句；旧库为 NULL），
/// 不带会话正文：材料口径仍是「摘要行 + 结论 + 用户事实」。
pub fn collect_sessions(
    store: &dyn SessionStore,
    workspace_key: &str,
    limit: u32,
) -> AgentResult<Vec<SessionSummaryInput>> {
    let summaries = store.list_workspace_session_summaries(workspace_key, limit, None)?;
    Ok(summaries.into_iter().map(session_input).collect())
}

fn session_input(summary: WorkspaceSessionSummary) -> SessionSummaryInput {
    SessionSummaryInput {
        session_id: summary.session_root_run_id,
        digest_line: format!("{} (turns={})", summary.title.trim(), summary.turn_count),
        status: Some(format!("{:?}", summary.status)),
        files: summary.files_changed,
        conclusion: summary.conclusion,
    }
}

/// 用户 `remember` / CLI 写下的事实行。
///
/// 归纳路径自己的产物（`tool_name = memory_induction`）不回流：否则归纳会拿自己的
/// 升格结果当新证据自我强化，而用户从未确认过那些内容。
pub fn collect_facts(
    memory: &dyn MemoryStore,
    workspace_key: &str,
) -> AgentResult<Vec<RememberedFactInput>> {
    let entries = memory.list_for_workspace(workspace_key)?;
    Ok(entries
        .into_iter()
        .filter(|entry| !entry.revoked)
        .filter(|entry| {
            matches!(
                entry.source,
                MemorySource::UserConfirmed | MemorySource::UserSaid
            )
        })
        .filter(|entry| entry.tool_name.as_deref() != Some(INDUCTION_WRITER))
        .map(|entry| RememberedFactInput {
            entry_id: entry.id,
            content: entry.content,
            user_confirmed: matches!(entry.source, MemorySource::UserConfirmed),
        })
        .collect())
}

// ---------------------------------------------------------------------------
// 水位
// ---------------------------------------------------------------------------

async fn load_watermark(store: Arc<SqliteStore>, workspace_key: String) -> InductionWatermark {
    let key = workspace_key.clone();
    let loaded = run_within(
        "memory_induction.watermark_load",
        BLOCKING_BUDGET,
        move || store.induction_watermark(&key),
    )
    .await;
    match loaded {
        Some(Ok(Some((last_run_ms, runs_today, day_start_ms)))) => InductionWatermark {
            last_run_ms,
            runs_today,
            day_start_ms,
        },
        // 读不到（新工作区 / 超时 / 库错）一律当「从未跑过」：`interval` 判定的默认值。
        _ => InductionWatermark::default(),
    }
}

async fn save_watermark(
    store: Arc<SqliteStore>,
    workspace_key: String,
    watermark: InductionWatermark,
    now_ms: i64,
) {
    let key = workspace_key.clone();
    let saved = run_within(
        "memory_induction.watermark_save",
        BLOCKING_BUDGET,
        move || {
            store.set_induction_watermark(
                &key,
                watermark.last_run_ms,
                watermark.runs_today,
                watermark.day_start_ms,
                now_ms,
            )
        },
    )
    .await;
    if !matches!(saved, Some(Ok(()))) {
        // 水位写不进去只影响下一次触发时机（可能重复跑一次），不影响已落库的候选。
        warn!(workspace_id = %workspace_key, "failed to persist induction watermark");
    }
}

// ---------------------------------------------------------------------------
// 调度与执行
// ---------------------------------------------------------------------------

/// ticker 的全部依赖（owned：跨 tick 复用）。
pub struct InductionJobDeps {
    /// `state.db`：候选队列 + 水位 + 工作区枚举。
    pub store: Arc<SqliteStore>,
    /// 会话摘要与未终结 Run（与 Run 避让用）。
    pub sessions: Arc<dyn SessionStore>,
    /// 材料侧：用户事实 + 升格写入。
    pub memory: Arc<dyn MemoryStore>,
    /// 归纳调用的模型客户端。
    pub model: Arc<dyn ModelClient>,
    /// 归纳调用的模型配置（已按 `[memory].induction_model` 解析）。
    pub model_config: ModelConfig,
    /// 记忆策略（写入门控 / `profile_enabled`）。
    pub policy: MemoryPolicy,
    /// 归纳配置（开关与阈值）。
    pub config: InductionConfig,
}

/// 启动空闲归纳调度。
///
/// 与 `laji_runtime::spawn_idle` 同语义但**按工作区逐个判定**：水位与阈值都是
/// 工作区级状态，把多工作区刷成一个采样值会让「某个区攒够了」被平均值掩盖。
/// 开关关闭时直接返回 `None`——不启动任何 ticker、不调模型、不碰库。
pub fn spawn_induction_scheduler(deps: InductionJobDeps) -> Option<tokio::task::JoinHandle<()>> {
    if !deps.config.enabled {
        info!("memory induction disabled by [memory].induction_enabled; no ticker started");
        return None;
    }
    let deps = Arc::new(deps);
    let flight = single_flight();
    info!(
        interval_hours = deps.config.interval_hours,
        min_sessions = deps.config.min_sessions,
        daily_max_runs = deps.config.daily_max_runs,
        model = %deps.model_config.model_id,
        "memory induction ticker started"
    );
    Some(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(IDLE_TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            // 单飞：上一次作业未结束则跳过本 tick。
            let Some(_guard) = try_acquire(&flight) else {
                continue;
            };
            let deps = deps.clone();
            if let Err(error) = run_due_workspaces(&deps).await {
                warn!(error = %error, "memory induction tick failed; ticker stays alive");
            }
        }
    }))
}

async fn run_due_workspaces(deps: &InductionJobDeps) -> AgentResult<()> {
    let store = deps.store.clone();
    let listed = run_within("memory_induction.workspaces", BLOCKING_BUDGET, move || {
        store.list_induction_workspaces(MAX_WORKSPACES_PER_TICK)
    })
    .await;
    let workspaces = match listed {
        Some(Ok(rows)) => rows,
        Some(Err(error)) => return Err(error),
        // 超时 / panic：本 tick 放弃，下一个 tick 重来。
        None => return Ok(()),
    };
    let now_ms = now_ms();
    for (workspace_key, session_count) in workspaces {
        if workspace_busy(deps, &workspace_key) {
            debug!(workspace_id = %workspace_key, "active run in workspace; induction yields");
            continue;
        }
        let watermark = load_watermark(deps.store.clone(), workspace_key.clone()).await;
        let sample = IdleSample {
            elapsed_ms: if watermark.last_run_ms > 0 {
                now_ms.saturating_sub(watermark.last_run_ms)
            } else {
                i64::MAX
            },
            terminal_sessions: session_count as usize,
            runs_today: if watermark.day_start_ms > 0
                && day_bucket(now_ms) == watermark.day_start_ms
            {
                watermark.runs_today
            } else {
                0
            },
        };
        if let Err(skip) = should_run_now(&deps.config, sample) {
            debug!(workspace_id = %workspace_key, skip = skip.reason(), "induction not due");
            continue;
        }
        if let Err(error) = run_workspace_induction(deps, &workspace_key, watermark, now_ms).await {
            warn!(workspace_id = %workspace_key, error = %error, "induction job failed");
        }
    }
    Ok(())
}

/// 本工作区是否有未终结的 Run；有则让路（不与 Run 争库锁与 CPU）。
fn workspace_busy(deps: &InductionJobDeps, workspace_key: &str) -> bool {
    deps.sessions
        .list_unfinished_runs()
        .map(|runs| {
            runs.iter()
                .any(|run| run.workspace_root.to_string_lossy() == workspace_key)
        })
        .unwrap_or(false)
}

async fn run_workspace_induction(
    deps: &InductionJobDeps,
    workspace_key: &str,
    watermark: InductionWatermark,
    now_ms: i64,
) -> AgentResult<()> {
    let key = workspace_key.to_string();
    let session_store = deps.sessions.clone();
    let memory = deps.memory.clone();
    let collected = run_within("memory_induction.collect", BLOCKING_BUDGET, move || {
        let sessions = collect_sessions(session_store.as_ref(), &key, MAX_MATERIAL_SESSIONS)?;
        let facts = collect_facts(memory.as_ref(), &key)?;
        Ok((sessions, facts))
    })
    .await;
    let (sessions, facts) = match collected {
        Some(Ok(input)) => input,
        Some(Err(error)) => return Err(error),
        None => return Ok(()),
    };

    // 采集 / 写回都走阻塞边界；`run_induction_once` 内部那几笔 SQLite 写入（一批 ≤ max_candidates
    // 行 + 一次裁决）故意不包：它头尾夹着一次真实的模型 `await`，整段进不了 blocking pool。
    // 代价有界且可接受——单飞锁保证只有一个 ticker 在写，且本工作区无活跃 Run 时才会跑到这里。
    let queue = SqliteInductionQueue::new(deps.store.clone());
    let call_model = model_caller(deps.model.clone(), deps.model_config.clone());
    let audit = InductionAuditContext::new(
        workspace_key.to_string(),
        String::new(),
        workspace_key.to_string(),
    );
    let job = InductionDeps {
        memory: deps.memory.as_ref(),
        queue: &queue,
        policy: &deps.policy,
        config: &deps.config,
        watermark: &watermark,
        workspace_id: workspace_key,
        sessions: &sessions,
        facts: &facts,
        call_model: call_model.as_ref(),
        audit: &audit,
    };
    let outcome = run_induction_once(&job, now_ms).await?;

    if outcome.advance_watermark {
        save_watermark(
            deps.store.clone(),
            workspace_key.to_string(),
            outcome.watermark,
            now_ms,
        )
        .await;
    }
    log_outcome(workspace_key, &outcome);
    Ok(())
}

fn log_outcome(workspace_key: &str, outcome: &InductionOutcome) {
    match outcome.skip {
        Some(skip) => {
            debug!(workspace_id = %workspace_key, skip = skip.reason(), "induction skipped")
        }
        None => info!(
            workspace_id = %workspace_key,
            sessions = outcome.material_lines,
            model_calls = outcome.model_calls,
            degraded = ?outcome.degraded,
            auto_promote = outcome.lanes.auto_promote,
            tentative = outcome.lanes.tentative,
            queued = outcome.lanes.queue,
            "memory induction finished"
        ),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{AgentResult, ChatMessage, ModelStream, ToolDefinition};

    struct StubModel;

    #[async_trait::async_trait]
    impl ModelClient for StubModel {
        async fn chat_stream(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolDefinition],
            _config: &ModelConfig,
        ) -> AgentResult<ModelStream> {
            Ok(Box::pin(futures::stream::empty()))
        }
    }

    fn open_store() -> Arc<SqliteStore> {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        store.migrate().unwrap();
        store
    }

    fn candidate(key: &str) -> CandidateRow {
        CandidateRow {
            candidate_key: key.into(),
            namespace: "__global__".into(),
            content: "用户希望回答先给一句话结论".into(),
            kind: "preference".into(),
            scope: "global".into(),
            confidence: 0.7,
            source: "llm".into(),
            lane: "queue".into(),
            status: "pending".into(),
            rationale: Some("rule: test".into()),
            evidence: vec![CandidateEvidence {
                session_id: "s1".into(),
                summary_line: "会话 1 (turns=3)".into(),
            }],
            evidence_count: 1,
            seen_count: 1,
            source_session_id: Some("s1".into()),
            created_at_ms: 10,
            updated_at_ms: 10,
            ..CandidateRow::default()
        }
    }

    /// 队列适配器必须真写 `state.db`：幂等键、证据、裁决、回滚都要能往返。
    #[test]
    fn queue_adapter_round_trips_through_state_db() {
        let store = open_store();
        let queue = SqliteInductionQueue::new(store.clone());
        let id = queue.upsert_candidate(&candidate("k1")).unwrap();
        assert!(id > 0, "插入必须返回真实行 id（不是 no-op 桩的 0）");

        let listed = queue.list_candidates(None, "pending", 10).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].evidence[0].session_id, "s1");
        assert_eq!(listed[0].evidence[0].summary_line, "会话 1 (turns=3)");

        // 同 `candidate_key` 再写：命中同一行，`seen_count` 自增而不是插第二行。
        let again = queue.upsert_candidate(&candidate("k1")).unwrap();
        assert_eq!(again, id);
        let listed = queue.list_candidates(None, "pending", 10).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].seen_count, 2);

        assert!(queue
            .decide_candidate(id, "accepted", Some("entry-1"), None, 99)
            .unwrap());
        assert!(queue
            .list_candidates(None, "pending", 10)
            .unwrap()
            .is_empty());
        let accepted = queue.list_candidates(None, "accepted", 10).unwrap();
        assert_eq!(accepted[0].promoted_entry_id.as_deref(), Some("entry-1"));

        // 整批回滚：写候选失败时调用方靠它撤掉本轮已写部分。
        queue.rollback_candidates(&[id]).unwrap();
        assert!(queue
            .list_candidates(None, "accepted", 10)
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn scheduler_is_not_started_when_disabled() {
        let store = open_store();
        let deps = InductionJobDeps {
            store: store.clone(),
            sessions: store.clone(),
            memory: store,
            model: Arc::new(StubModel),
            model_config: ModelConfig::direct("openai_compatible", "test", ""),
            policy: MemoryPolicy::default(),
            config: InductionConfig::default(),
        };
        assert!(
            spawn_induction_scheduler(deps).is_none(),
            "开关关闭时不得启动 ticker"
        );
    }
}
