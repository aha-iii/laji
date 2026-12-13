//! 单任务执行：进程内组装 `RunExecutor`（不经 gRPC），在 `/tmp` 隔离目录里跑 fixture，
//! 从事件流与 store 汇总指标，再执行 `check.toml` 断言。
//!
//! 每个任务独占：工作区副本、SQLite（state.db）、`RunExecutor`、模型客户端；
//! 任务之间没有共享可变状态，因此 `--jobs N` 直接并发。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use laji_context::{ContextBudget, ContextHints};
use laji_core::SwappableGovernance;
use laji_core::{
    validate_workspace_root, ApprovalMode, CheckpointStore, ContextSection, GovernanceEngine,
    ModelClient, ModelConfig, Role, RunStatus, RuntimeSection, SessionStore, StoredRunEvent,
};
use laji_model::HttpModelClient;
use laji_planner::build_planner;
use laji_policy::ChainedGovernanceEngine;
use laji_runtime::{
    ApprovalRegistry, CancelRegistry, ContextEngine, Decision, EventBus, EventSubscriberRegistry,
    HookRunner, ReadContentCache, RunControlPlane, RunExecutor, SessionToolCache, StartRunParams,
    ToolCancelRegistry,
};
use laji_store::SqliteStore;
use laji_tools::ToolRegistry;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::checks::{run_checks, snapshot_tree, CheckResult, RunObservation};
use crate::error::{EvalError, EvalResult};
use crate::replay::{MeteredModelClient, RecordingModelClient, ReplayModelClient};
use crate::task::{Category, Fixture};

/// 模型来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelSource {
    /// 真实 provider：API key 从环境变量读取（与 daemon 相同规则）。
    Live,
    /// `fixtures/<task>/replay/<slug>.jsonl`；`strict = false` 忽略已有指纹（配合 `seal_replays` 重新封印）。
    Replay { slug: String, strict: bool },
    /// 包装 Live，把每次调用写入 `replay/<slug>.jsonl`；`slug = None` 时用 `model_id`。
    Record { slug: Option<String> },
}

impl ModelSource {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Replay { .. } => "replay",
            Self::Record { .. } => "record",
        }
    }
}

/// 状态轮询间隔：Loop 完成后 store 立即可见，25 ms 在延迟与 SQLite 读压力之间取平衡。
const POLL_INTERVAL: Duration = Duration::from_millis(25);
/// harness 超时后等待 `CancelRun` 生效的上限。
const CANCEL_GRACE: Duration = Duration::from_secs(10);
/// 从 store 一次列出的 Run 上限；单任务不会产生更多 Run（子 agent 受深度与预算约束）。
const MAX_RUNS_PER_TASK: u32 = 200;
/// 隔离目录前缀；`cleanup_stale` 与脚本按它识别残留。
pub const TMP_PREFIX: &str = "nerve-eval";

/// 一次评测的运行参数。
#[derive(Debug, Clone)]
pub struct RunOptions {
    pub model_source: ModelSource,
    /// Live / Record 使用的 provider 与 model_id；Replay 只把它写进 `runs.model_json`。
    pub model: ModelConfig,
    /// 隔离目录的父目录（默认 `std::env::temp_dir()`）。
    pub tmp_root: PathBuf,
    /// 保留隔离目录供排查。
    pub keep_workspaces: bool,
    /// Replay 成功后把观测到的请求摘要写回录制文件（未封印的手写录制首次运行后使用）。
    pub seal_replays: bool,
}

/// 按工具聚合的调用统计。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolStat {
    pub calls: u32,
    pub failures: u32,
    pub total_ms: u64,
}

/// 单任务结果；`report.json` 的基本单元。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunResult {
    pub task_id: String,
    pub title: String,
    pub category: Category,
    pub tags: Vec<String>,
    pub passed: bool,
    /// 最终 Run 的终态（小写）；harness 超时 / 未启动时为 `None`。
    pub status: Option<String>,
    pub checks: Vec<CheckResult>,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub duration_ms: u64,
    /// 模型调用次数（含子 agent、Plan 续接与对话压缩）。
    pub turns: u32,
    /// harness 层错误或 Run 的 `RunError`（`code: message`）。
    pub error: Option<String>,
    pub compactions: u32,
    pub subagents: u32,
    pub tool_stats: BTreeMap<String, ToolStat>,
    pub final_text: String,
    pub run_ids: Vec<String>,
}

impl RunResult {
    fn harness_failure(fixture: &Fixture, started: Instant, error: String) -> Self {
        Self {
            task_id: fixture.task.id.clone(),
            title: fixture.task.title.clone(),
            category: fixture.task.category,
            tags: fixture.task.tags.clone(),
            passed: false,
            status: None,
            checks: Vec::new(),
            tokens_in: 0,
            tokens_out: 0,
            tool_calls: 0,
            tool_failures: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            turns: 0,
            error: Some(error),
            compactions: 0,
            subagents: 0,
            tool_stats: BTreeMap::new(),
            final_text: String::new(),
            run_ids: Vec::new(),
        }
    }
}

/// 从事件流汇总的统计。
#[derive(Debug, Default)]
struct EventStats {
    tokens_in: u64,
    tokens_out: u64,
    tool_calls: u32,
    tool_failures: u32,
    files_changed_events: u32,
    compactions: u32,
    subagents: u32,
    tool_stats: BTreeMap<String, ToolStat>,
    /// 首个 `RunError`（code, message）。
    first_error: Option<(String, String)>,
    /// Plan 批准后的续接 Run。
    continuation_run_id: Option<String>,
}

impl EventStats {
    fn absorb(&mut self, events: &[StoredRunEvent]) {
        let mut call_tool: BTreeMap<String, String> = BTreeMap::new();
        for e in events {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&e.payload_json) else {
                continue;
            };
            match v["type"].as_str().unwrap_or_default() {
                "tool_started" => {
                    let call_id = v["call_id"].as_str().unwrap_or_default().to_string();
                    let tool = v["tool"].as_str().unwrap_or("?").to_string();
                    self.tool_calls += 1;
                    self.tool_stats.entry(tool.clone()).or_default().calls += 1;
                    call_tool.insert(call_id, tool);
                }
                "tool_finished" => {
                    let call_id = v["call_id"].as_str().unwrap_or_default();
                    let tool = call_tool
                        .get(call_id)
                        .cloned()
                        .unwrap_or_else(|| "?".to_string());
                    let stat = self.tool_stats.entry(tool).or_default();
                    stat.total_ms += v["ms"].as_u64().unwrap_or(0);
                    if v["ok"].as_bool() == Some(false) {
                        self.tool_failures += 1;
                        stat.failures += 1;
                    }
                }
                "metrics" => {
                    self.tokens_in += v["input"].as_u64().unwrap_or(0);
                    self.tokens_out += v["output"].as_u64().unwrap_or(0);
                }
                "files_changed" => {
                    if v["summary"].as_bool() != Some(true) {
                        self.files_changed_events += 1;
                    }
                }
                "context_compacted" => self.compactions += 1,
                "subagent_started" => self.subagents += 1,
                "error" => {
                    if self.first_error.is_none() {
                        self.first_error = Some((
                            v["code"].as_str().unwrap_or_default().to_string(),
                            v["message"].as_str().unwrap_or_default().to_string(),
                        ));
                    }
                }
                "plan_resolved" => {
                    if v["approved"].as_bool() == Some(true) {
                        let id = v["continuation_run_id"].as_str().unwrap_or_default();
                        if !id.is_empty() {
                            self.continuation_run_id = Some(id.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// 复制出来的工作区文件统一设置的修改时间（2026-01-01T00:00:00Z）。
///
/// `builtin:glob` 按 mtime 降序输出；拷贝产生的 mtime 取决于拷贝顺序与时钟粒度，
/// 会让同一 fixture 两次运行的工具输出顺序不同，进而破坏回放指纹。固定 mtime 后排序退化为路径序。
const FIXTURE_MTIME_UNIX_SECS: u64 = 1_767_225_600;

/// 递归复制目录（fixture `workspace/` → 隔离目录），并把每个文件的 mtime 归一化。
pub fn copy_dir(src: &Path, dst: &Path) -> EvalResult<()> {
    let io = |p: &Path, e: std::io::Error| EvalError::Io {
        path: p.to_path_buf(),
        source: e,
    };
    std::fs::create_dir_all(dst).map_err(|e| io(dst, e))?;
    let mtime = std::time::UNIX_EPOCH + Duration::from_secs(FIXTURE_MTIME_UNIX_SECS);
    for entry in std::fs::read_dir(src).map_err(|e| io(src, e))? {
        let entry = entry.map_err(|e| io(src, e))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ty = entry.file_type().map_err(|e| io(&from, e))?;
        if ty.is_dir() {
            copy_dir(&from, &to)?;
        } else if ty.is_file() {
            std::fs::copy(&from, &to).map_err(|e| io(&from, e))?;
            std::fs::File::options()
                .write(true)
                .open(&to)
                .and_then(|f| f.set_modified(mtime))
                .map_err(|e| io(&to, e))?;
        }
    }
    Ok(())
}

/// 评测用 `[context]`：保留 task 覆盖的压缩阈值，关闭易随宿主环境变化的 L0/L1 注入。
fn eval_context_section(task: &crate::task::TaskSpec) -> ContextSection {
    let mut s = task.context.apply(ContextSection::default());
    s.git_status_lines = 0;
    s.repo_map_tokens = 0;
    s.snippets_tokens = 0;
    s.snippet_count = 0;
    s.memory_tokens = 0;
    s.snapshot_entries = 0;
    s.personalized_repo_map = false;
    if task.tags.iter().any(|t| t == "memory") {
        s.session_memory_auto_remember = false;
        s.compact_at_messages = 0;
        s.compact_at_tokens = 0;
        s.pre_query_compact_history_tokens = 0;
        s.query_refine_clarify = false;
    }
    s
}

/// 在隔离工作区初始化独立 git 仓库，避免 `git status` / 规则加载向上泄漏到 monorepo 宿主。
fn init_fixture_git_repo(ws: &Path) -> EvalResult<()> {
    if ws.join(".git").exists() {
        return Ok(());
    }
    match std::process::Command::new("git")
        .current_dir(ws)
        .args(["init", "-q"])
        .status()
    {
        Ok(s) if s.success() => Ok(()),
        Ok(_) => {
            warn!(path = %ws.display(), "git init failed; replay digests may be non-deterministic");
            Ok(())
        }
        Err(e) => {
            warn!(path = %ws.display(), error = %e, "git unavailable; replay digests may be non-deterministic");
            Ok(())
        }
    }
}

/// 隔离目录：`<tmp_root>/nerve-eval-<task-id>`；已存在的同名残留先删除。
/// 路径 intentionally 不含 pid，以便 replay digest 中的 workspace 根稳定。
fn task_dir(opts: &RunOptions, task_id: &str) -> EvalResult<PathBuf> {
    let dir = opts.tmp_root.join(format!("{TMP_PREFIX}-{task_id}"));
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| EvalError::Io {
            path: dir.clone(),
            source: e,
        })?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| EvalError::Io {
        path: dir.clone(),
        source: e,
    })?;
    Ok(dir)
}

/// 删除本进程与历史进程遗留的 `nerve-eval-*` 目录；返回删除数。
pub fn cleanup_stale(tmp_root: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(tmp_root) else {
        return 0;
    };
    let mut n = 0;
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(&format!("{TMP_PREFIX}-"))
            && entry.path().is_dir()
            && std::fs::remove_dir_all(entry.path()).is_ok()
        {
            n += 1;
        }
    }
    n
}

struct Assembled {
    exec: Arc<RunExecutor>,
    store: Arc<dyn SessionStore>,
    metered: Arc<MeteredModelClient>,
    replay: Option<Arc<ReplayModelClient>>,
    recorder: Option<Arc<RecordingModelClient>>,
}

/// 按 `ModelSource` 构造的模型客户端：Loop 使用的 trait 对象 + harness 需要直接访问的具体装饰器。
struct ModelStack {
    base: Arc<dyn ModelClient>,
    replay: Option<Arc<ReplayModelClient>>,
    recorder: Option<Arc<RecordingModelClient>>,
}

fn build_model(fixture: &Fixture, opts: &RunOptions) -> EvalResult<ModelStack> {
    Ok(match &opts.model_source {
        ModelSource::Live => ModelStack {
            base: Arc::new(HttpModelClient::new()),
            replay: None,
            recorder: None,
        },
        ModelSource::Replay { slug, strict } => {
            let client = Arc::new(ReplayModelClient::from_file(
                &fixture.replay_path(slug),
                *strict,
            )?);
            ModelStack {
                base: client.clone(),
                replay: Some(client),
                recorder: None,
            }
        }
        ModelSource::Record { slug } => {
            let slug = slug
                .clone()
                .unwrap_or_else(|| sanitize_slug(&opts.model.model_id));
            let client = Arc::new(RecordingModelClient::new(
                Arc::new(HttpModelClient::new()),
                fixture.replay_path(&slug),
            ));
            ModelStack {
                base: client.clone(),
                replay: None,
                recorder: Some(client),
            }
        }
    })
}

/// 在隔离目录内组装 `RunExecutor`：与 daemon 相同的 builtin 工具、策略引擎、索引与上下文引擎，
/// 差别只有模型来源、临时 SQLite 与关闭的审计。
async fn assemble(
    fixture: &Fixture,
    opts: &RunOptions,
    dir: &Path,
    _ws: &Path,
) -> EvalResult<Assembled> {
    let sqlite = Arc::new(SqliteStore::open(&dir.join("state.db"))?);
    let store = sqlite.clone() as Arc<dyn SessionStore>;
    let checkpoints = sqlite.clone() as Arc<dyn CheckpointStore>;
    store.migrate()?;
    sqlite.set_memory_write_gate(laji_memory::MemoryPolicy::default().write_gate);

    let mut tools = ToolRegistry::builtin();

    let ModelStack {
        base,
        replay,
        recorder,
    } = build_model(fixture, opts)?;
    let metered = Arc::new(MeteredModelClient::new(base));

    let exec = Arc::new(RunExecutor {
        store: store.clone(),
        model: metered.clone() as Arc<dyn ModelClient>,
        tools,
        governance: Arc::new(SwappableGovernance::new(Arc::new(
            ChainedGovernanceEngine::from_permissions(&Default::default()).unwrap(),
        ))),
        workspace_governance: std::sync::RwLock::new(None),
        capabilities: laji_core::CapabilitiesSection::default(),
        bus: EventBus::default(),
        control: RunControlPlane::new(CancelRegistry::default(), ApprovalRegistry::default()),
        tool_cancel: Arc::new(ToolCancelRegistry::default()),
        hooks: Arc::new(HookRunner::default()),
        event_subscribers: Arc::new(EventSubscriberRegistry::default()),
        audit: None,
        context_budget: ContextBudget::default(),
        checkpoints,
        context: ContextEngine::new(
            laji_rag::build_pipeline(
                &laji_core::RagSection::default(),
                Some(sqlite.clone() as Arc<dyn laji_core::MemoryStore>),
                laji_memory::MemoryPolicy::default(),
                laji_core::WebToolsSection::default(),
                Vec::new(),
            ),
            &eval_context_section(&fixture.task),
            &laji_core::VisionFallbackSection::default(),
        ),
        runtime: std::sync::RwLock::new(RuntimeSection::default()),
        // 评测无人审批：Plan 批准后的续接 Run 也自动放行。
        plan_continuation_mode: ApprovalMode::Auto,
        // 评测不做回退（回放模型只有一个），价格表沿用内置以便报告成本。
        router: Arc::new(tokio::sync::RwLock::new(
            laji_core::ModelRouter::from_section(
                &laji_core::ModelSection::default(),
                laji_model::builtin_price_table(),
            )
            .expect("default model section is valid"),
        )),
        session_tool_cache: Arc::new(SessionToolCache::default()),
        read_content_cache: Arc::new(ReadContentCache::default()),
        planner: build_planner(&Default::default()),
        memory: sqlite.clone(),
        memory_policy: laji_memory::MemoryPolicy::default(),
        extensions: Arc::new(laji_extensions::ExtensionRegistry::new()),
        harness: Arc::new(laji_runtime::HarnessRegistry::default()),
        tools_config: laji_core::ToolsSection::default(),
        hints_config: std::sync::RwLock::new(laji_core::HintsSection::default()),
        agent_graph: sqlite.clone(),
        subagent_pending: laji_runtime::SubagentPendingRegistry::default(),
        subagent_steer: laji_runtime::SubagentSteerRegistry::default(),
        intent_router: None,
        query_refiner: None,
        system_prompt_composer: laji_extensions::build_system_prompt_composer(None)
            .expect("prompt profile catalog"),
        sandbox_port: laji_tools::default_sandbox_port(),
        gate: std::sync::OnceLock::new(),
    });
    Ok(Assembled {
        exec,
        store,
        metered,
        replay,
        recorder,
    })
}

/// `model_id` → 文件名安全的 slug（`gpt-4o-mini` 不变；`claude/3.5` → `claude_3.5`）。
pub fn sanitize_slug(model_id: &str) -> String {
    let s: String = model_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        "default".into()
    } else {
        s
    }
}

/// 等待 Run 终结；`AWAITING_APPROVAL` 时自动批准全部待审批项（评测唯一会出现的是 Plan 的 `plan` 票据）。
async fn wait_terminal(a: &Assembled, run_id: &str) -> EvalResult<RunStatus> {
    loop {
        let status = a.store.get_run(run_id)?.status;
        if status.is_terminal() {
            return Ok(status);
        }
        if status == RunStatus::AwaitingApproval {
            for call_id in a.exec.approvals().pending_for(run_id).await {
                info!(run_id, call_id, "auto-approving");
                a.exec
                    .approvals()
                    .resolve(run_id, &call_id, Decision::Approve)
                    .await;
            }
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// 跟随 Plan 续接链直到最终 Run 终结；返回 (最终 run_id, 终态)。
async fn wait_chain(a: &Assembled, mut run_id: String) -> EvalResult<(String, RunStatus)> {
    loop {
        let status = wait_terminal(a, &run_id).await?;
        let mut stats = EventStats::default();
        stats.absorb(&a.store.list_events(&run_id, 0)?);
        match stats.continuation_run_id {
            Some(next) if status == RunStatus::Completed => run_id = next,
            _ => return Ok((run_id, status)),
        }
    }
}

/// 执行一个 fixture。任何 harness 层错误都折成 `RunResult.error`，不向上冒泡：
/// 一个任务的环境问题不该让整份报告消失。
pub async fn run_task(fixture: &Fixture, opts: &RunOptions) -> RunResult {
    let started = Instant::now();
    match run_task_inner(fixture, opts).await {
        Ok(r) => r,
        Err(e) => {
            warn!(task = %fixture.task.id, error = %e, "task failed in harness");
            RunResult::harness_failure(fixture, started, e.to_string())
        }
    }
}

async fn run_task_inner(fixture: &Fixture, opts: &RunOptions) -> EvalResult<RunResult> {
    let dir = task_dir(opts, &fixture.task.id)?;
    let ws_raw = dir.join("ws");
    copy_dir(&fixture.workspace_dir(), &ws_raw)?;
    init_fixture_git_repo(&ws_raw)?;
    let ws = validate_workspace_root(&ws_raw.to_string_lossy())?;
    let before = snapshot_tree(&ws).map_err(|e| EvalError::Io {
        path: ws.clone(),
        source: e,
    })?;

    let a = assemble(fixture, opts, &dir, &ws).await?;
    let approval_mode = fixture.effective_approval_mode();
    let run_started = Instant::now();
    let root_id = a
        .exec
        .start_run(StartRunParams {
            workspace_root: ws.clone(),
            user_prompt: fixture.task.prompt.clone(),
            hints: ContextHints {
                explicit_paths: fixture.task.attach_files.clone(),
                ..ContextHints::default()
            },
            budget: fixture.task.budget.to_run_budget(),
            model: opts.model.clone(),
            approval_mode,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
            memory_policy: laji_core::MemoryMode::Inherit,
            parent_run_id: None,
            fork_from_run_id: None,
            preset: None,
            mcp_servers: Vec::new(),
            run_mode: 1,
            tool_surface: laji_core::ToolSurface::Code,
            tool_surface_explicit: true,
            expert: String::new(),
            start_held: false,
            reject_when_no_slot: false,
            schedule_job_id: None,
            extra_tools: Vec::new(),
        })
        .await?;

    let timeout = Duration::from_secs(fixture.task.timeout_s);
    let (final_id, final_status, timed_out) =
        match tokio::time::timeout(timeout, wait_chain(&a, root_id.clone())).await {
            Ok(Ok((id, status))) => (id, Some(status), false),
            Ok(Err(e)) => return Err(e),
            Err(_) => {
                warn!(task = %fixture.task.id, "harness timeout; cancelling");
                // 取消根 Run 与它可能仍在跑的续接 / 子 Run（级联只从父到子，续接 Run 单独取消）。
                for r in a.store.list_runs(MAX_RUNS_PER_TASK, true)? {
                    if !r.status.is_terminal() {
                        a.exec.cancel().cancel(&r.run_id).await;
                    }
                }
                let _ = tokio::time::timeout(CANCEL_GRACE, wait_chain(&a, root_id.clone())).await;
                (root_id.clone(), None, true)
            }
        };
    let duration_ms = run_started.elapsed().as_millis() as u64;

    // 汇总本任务 store 内全部 Run（根 + 续接 + 子 agent）。
    let runs = a.store.list_runs(MAX_RUNS_PER_TASK, true)?;
    let mut stats = EventStats::default();
    let mut run_ids = Vec::new();
    for r in &runs {
        run_ids.push(r.run_id.clone());
        stats.absorb(&a.store.list_events(&r.run_id, 0)?);
    }
    let final_events = a.store.list_events(&final_id, 0)?;
    let mut final_stats = EventStats::default();
    final_stats.absorb(&final_events);
    let final_text = a
        .store
        .load_messages(&final_id)?
        .iter()
        .rev()
        .find(|m| m.role == Role::Assistant && !m.content.trim().is_empty())
        .map(|m| m.content.clone())
        .unwrap_or_default();

    let mut error = final_stats
        .first_error
        .as_ref()
        .map(|(c, m)| format!("{c}: {m}"));
    if timed_out {
        error = Some(format!("harness timeout after {}s", fixture.task.timeout_s));
    }
    // 回放错配 / 耗尽：即使 fixture 期望 `failed`，也不能算通过——失败原因不是被评测的行为。
    let replay_mismatch = a.replay.as_ref().and_then(|r| r.take_mismatch());
    if let Some(mm) = &replay_mismatch {
        error = Some(mm.to_string());
    }

    let obs = RunObservation {
        status: final_status,
        error_code: final_stats.first_error.as_ref().map(|(c, _)| c.clone()),
        final_text: final_text.clone(),
        tool_calls: stats.tool_calls,
        tool_failures: stats.tool_failures,
        subagents: stats.subagents,
        files_changed_events: stats.files_changed_events,
    };
    let checks = run_checks(fixture, &ws, &before, &obs).await;
    let checks_ok = checks.iter().all(|c| c.passed);
    let passed = checks_ok && !timed_out && replay_mismatch.is_none();

    if let Some(replay) = &a.replay {
        let used = replay.calls_made();
        let recorded = replay.recorded() as u32;
        if used < recorded {
            warn!(task = %fixture.task.id, used, recorded, "replay has unused records");
        }
        if opts.seal_replays && passed {
            let path = match &opts.model_source {
                ModelSource::Replay { slug, .. } => fixture.replay_path(slug),
                _ => unreachable!("replay client only exists for ModelSource::Replay"),
            };
            crate::replay::save_replay(&path, &replay.sealed_records())?;
            info!(task = %fixture.task.id, path = %path.display(), "replay sealed");
        }
    }
    if let Some(rec) = &a.recorder {
        rec.flush()?;
    }

    let result = RunResult {
        task_id: fixture.task.id.clone(),
        title: fixture.task.title.clone(),
        category: fixture.task.category,
        tags: fixture.task.tags.clone(),
        passed,
        status: final_status.map(|s| format!("{s:?}").to_lowercase()),
        checks,
        tokens_in: stats.tokens_in,
        tokens_out: stats.tokens_out,
        tool_calls: stats.tool_calls,
        tool_failures: stats.tool_failures,
        duration_ms,
        turns: a.metered.calls(),
        error,
        compactions: stats.compactions,
        subagents: stats.subagents,
        tool_stats: stats.tool_stats,
        final_text,
        run_ids,
    };

    drop(a);
    if !opts.keep_workspaces {
        if let Err(e) = std::fs::remove_dir_all(&dir) {
            warn!(path = %dir.display(), error = %e, "cannot remove task dir");
        }
    }
    Ok(result)
}

/// 并发执行全部 fixture（`jobs` 上限），结果按 fixture 顺序返回。
pub async fn run_all(fixtures: &[Fixture], opts: &RunOptions, jobs: usize) -> Vec<RunResult> {
    use futures::StreamExt;
    let jobs = jobs.max(1);
    let mut results: Vec<Option<RunResult>> = vec![None; fixtures.len()];
    let mut stream = futures::stream::iter(fixtures.iter().enumerate())
        .map(|(i, f)| async move {
            info!(task = %f.task.id, "start");
            let r = run_task(f, opts).await;
            info!(task = %f.task.id, passed = r.passed, ms = r.duration_ms, "done");
            (i, r)
        })
        .buffer_unordered(jobs);
    while let Some((i, r)) = stream.next().await {
        results[i] = Some(r);
    }
    results.into_iter().flatten().collect()
}
