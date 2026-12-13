//! 子 agent runtime：`SubagentService` 实现（sync / async / control）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use laji_context::ContextHints;
use laji_core::{
    AgentError, AgentGraphStore, AgentResult, AgentSpawnEdge, ApprovalMode, ModelConfig, Role,
    RunBudget, RunKind, RunSideEvent, RunStatus, RuntimeSpec, SubagentIsolation, SubagentJobStatus,
    SubagentJobView, SubagentKind, SubagentListFilter, SubagentOutcome, SubagentService,
    SubagentSpawnMode, SubagentSpawnRequest, ToolSurface,
};
use laji_expert::ResolvedExpertCapabilities;
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{RunStatus as ProtoRunStatus, SubagentFinished};
use laji_subagent::{build_user_prompt, handoff_pack_from_request, ui_description};
use serde_json::json;
use tokio::sync::mpsc;
use tracing::{info, warn};
use uuid::Uuid;

use crate::events::RunEventWriter;
use crate::executor::{spawn_run, SpawnSpec};
use crate::hooks::run_subagent_hook;
use crate::preset::approval_mode_with_preset;
use crate::r#loop::RunDeps;
use laji_core::HookEvent;

const CHILD_STATUS_POLL: Duration = Duration::from_millis(500);
const PARENT_EVENT_RETRY_MAX: u32 = 5;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 父 Run 已终态时的 SubagentFinished 落库；并发 detached 完成时续号重试 UNIQUE。
async fn emit_parent_subagent_finished(
    deps: &RunDeps,
    parent_run_id: &str,
    child_run_id: &str,
    status: RunStatus,
    summary_len: u32,
) -> AgentResult<()> {
    let payload = Payload::SubagentFinished(SubagentFinished {
        child_run_id: child_run_id.to_string(),
        status: status as i32,
        summary_len,
    });
    let mut last_err: Option<AgentError> = None;
    for attempt in 0..PARENT_EVENT_RETRY_MAX {
        let mut writer = RunEventWriter::open(
            parent_run_id,
            deps.store.clone(),
            deps.bus.clone(),
            deps.audit.clone(),
            deps.runtime.stream_limits(),
        )?;
        match writer.emit(payload.clone()).await {
            Ok(_) => return Ok(()),
            Err(e @ AgentError::Store(_)) => {
                last_err = Some(e);
                if attempt + 1 < PARENT_EVENT_RETRY_MAX {
                    tokio::time::sleep(Duration::from_millis(8 * (attempt as u64 + 1))).await;
                }
            }
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        AgentError::Store("failed to append subagent_finished after retries".into())
    }))
}

fn subagent_diag(deps: &RunDeps, run_id: &str, phase: &str, detail: serde_json::Value) {
    if let Some(audit) = &deps.audit {
        audit.record_diagnostic(run_id, phase, detail);
    }
}

/// Async 完成、尚未注入父 messages 的投递项。
#[derive(Debug, Clone)]
pub struct PendingSubagentDelivery {
    pub child_run_id: String,
    pub summary: String,
    pub status: RunStatus,
}

/// 父 Run 级 pending 队列（跨 turn）。
#[derive(Clone, Default)]
pub struct SubagentPendingRegistry {
    inner: Arc<Mutex<HashMap<String, Vec<PendingSubagentDelivery>>>>,
}

/// 父 → 子 steer 消息；子 Loop 每 turn 开头 drain。
#[derive(Clone, Default)]
pub struct SubagentSteerRegistry {
    inner: Arc<Mutex<HashMap<String, Vec<String>>>>,
}

impl SubagentSteerRegistry {
    pub fn push(&self, child_run_id: &str, message: String) {
        if message.trim().is_empty() {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            g.entry(child_run_id.to_string()).or_default().push(message);
        }
    }

    pub fn drain(&self, run_id: &str) -> Vec<String> {
        self.inner
            .lock()
            .ok()
            .and_then(|mut g| g.remove(run_id))
            .unwrap_or_default()
    }
}

impl SubagentPendingRegistry {
    pub fn push(&self, parent_run_id: &str, item: PendingSubagentDelivery) {
        if let Ok(mut g) = self.inner.lock() {
            g.entry(parent_run_id.to_string()).or_default().push(item);
        }
    }

    pub fn drain(&self, parent_run_id: &str) -> Vec<PendingSubagentDelivery> {
        self.inner
            .lock()
            .ok()
            .and_then(|mut g| g.remove(parent_run_id))
            .unwrap_or_default()
    }
}

#[derive(Clone)]
pub(crate) struct ParentInfo {
    pub run_id: String,
    pub root_run_id: String,
    pub workspace: PathBuf,
    pub model: Arc<RwLock<ModelConfig>>,
    pub approval_mode: ApprovalMode,
    pub sandbox_policy: laji_core::SandboxPolicy,
    /// 子 Run 继承父 Run 的记忆档位（「off」不能在子 agent 里被重新打开）。
    pub memory_policy: laji_core::MemoryMode,
    pub budget: RunBudget,
    pub deadline: Instant,
    pub depth: u32,
    pub mcp_servers: Vec<String>,
    pub ui_locale: String,
    /// Intent-routed surface of the parent Run (Chat vs Code).
    pub parent_tool_surface: laji_core::ToolSurface,
    pub parent_suppress_repo: bool,
}

pub(crate) struct LoopSubagentService {
    pub deps: RunDeps,
    pub parent: ParentInfo,
    pub side: mpsc::UnboundedSender<RunSideEvent>,
    pub graph: Arc<dyn AgentGraphStore>,
    pub pending: SubagentPendingRegistry,
}

struct SpawnedChild {
    child_id: String,
}

fn tool_allowlist_needs_repo(list: &[String]) -> bool {
    const REPO_TOOL_NAMES: &[&str] = &[
        "read_file",
        "grep",
        "glob",
        "apply_patch",
        "write_file",
        "list_dir",
        "run_terminal_cmd",
        "run_terminal",
        "search_replace",
    ];
    list.iter().any(|n| {
        let bare = n
            .strip_prefix("builtin:")
            .or_else(|| n.strip_prefix("mcp:"))
            .unwrap_or(n.as_str());
        REPO_TOOL_NAMES.contains(&bare)
    })
}

/// Chat / Creative / Companion 父 Run：无 `agent` 时子 Run 走 Chat；带 `agent` 时按专家挂载工具选面
/// （有仓库工具 → Code，否则 Chat + expert allowlist）。
///
/// 伙伴面本来没有 `subagent` 工具，这一支是防将来白名单放开时子 Run 静默拿到 Code 面
/// （= 工程手册 + 仓库工具全集），而不是 Chat。
fn child_tool_surface_for_spawn(
    parent: &ParentInfo,
    delegated_expert: bool,
    expert_caps: &Option<ResolvedExpertCapabilities>,
) -> (ToolSurface, bool) {
    if delegated_expert {
        match expert_caps.as_ref().and_then(|c| c.tool_allowlist.as_ref()) {
            // 未声明 tools = 不额外收窄，按 Code 面交付完整 repo 能力（如软件开发专家）。
            None => return (ToolSurface::Code, true),
            Some(list) if tool_allowlist_needs_repo(list) => return (ToolSurface::Code, true),
            Some(_) => return (ToolSurface::Chat, false),
        }
    }
    if parent.parent_suppress_repo
        || matches!(
            parent.parent_tool_surface,
            ToolSurface::Chat | ToolSurface::Creative | ToolSurface::Companion
        )
    {
        return (ToolSurface::Chat, false);
    }
    (ToolSurface::Code, true)
}

/// remote 隔离：`child_workspace` 存 `remote://{backend}/{handle}|{path}`。
fn encode_remote_workspace(backend_id: &str, handle_id: &str, workspace: &str) -> String {
    format!("remote://{backend_id}/{handle_id}|{workspace}")
}

fn decode_remote_workspace(raw: &str) -> Option<(String, String, String)> {
    let rest = raw.strip_prefix("remote://")?;
    let (left, workspace) = rest.split_once('|')?;
    if workspace.is_empty() {
        return None;
    }
    if let Some((backend_id, handle_id)) = left.split_once('/') {
        if !backend_id.is_empty() && !handle_id.is_empty() {
            return Some((
                backend_id.to_string(),
                handle_id.to_string(),
                workspace.to_string(),
            ));
        }
    }
    // 兼容 v3：`remote://{handle_id}|{path}`
    if !left.is_empty() {
        return Some((String::new(), left.to_string(), workspace.to_string()));
    }
    None
}

impl LoopSubagentService {
    fn parent_run_accepts_side_events(&self) -> bool {
        match self.deps.store.get_run(&self.parent.run_id) {
            Ok(record) => matches!(
                record.status,
                RunStatus::Created | RunStatus::Executing | RunStatus::AwaitingApproval
            ),
            Err(_) => false,
        }
    }

    fn child_budget(&self, req: &SubagentSpawnRequest) -> AgentResult<RunBudget> {
        let cfg = &self.deps.runtime;
        let remaining = self
            .parent
            .deadline
            .saturating_duration_since(Instant::now())
            .as_secs() as u32;
        if remaining == 0 {
            return Err(AgentError::Tool(
                "parent run has no wall-clock budget left for a sub-agent".into(),
            ));
        }
        // 0 = 沿用旧的父 Run 剩余时间；> 0 = 子 Run 的独立墙钟上限。
        let max_wall_seconds = if cfg.subagent_max_wall_seconds > 0 {
            cfg.subagent_max_wall_seconds
        } else {
            remaining
        };
        let max_turns = match req.max_turns {
            Some(t) if t > 0 => t.min(cfg.subagent_max_turns),
            _ => cfg.subagent_max_turns,
        };
        // 子 Run 的输出上限独立于父 Run；0 = 沿用父 Run 的值。
        let max_output_tokens = if cfg.subagent_max_output_tokens > 0 {
            cfg.subagent_max_output_tokens
        } else {
            self.parent.budget.max_output_tokens
        };
        Ok(RunBudget {
            max_tool_calls: cfg.subagent_max_tool_calls,
            max_output_tokens: max_output_tokens.max(1),
            max_wall_seconds,
            max_turns,
        })
    }

    fn child_mode(&self, kind: SubagentKind) -> AgentResult<ApprovalMode> {
        match kind {
            SubagentKind::Explore => Ok(ApprovalMode::ReadOnly),
            SubagentKind::General if self.parent.approval_mode.is_read_only_toolset() => {
                Err(AgentError::Tool(
                    "kind=general is not allowed in a read-only / plan run; use kind=explore"
                        .into(),
                ))
            }
            SubagentKind::General => Ok(self.parent.approval_mode),
        }
    }

    fn check_depth(&self) -> AgentResult<u32> {
        let depth = self.parent.depth + 1;
        if depth > self.deps.runtime.max_subagent_depth {
            return Err(AgentError::Tool(format!(
                "sub-agent nesting limit ({}) reached",
                self.deps.runtime.max_subagent_depth
            )));
        }
        Ok(depth)
    }

    fn check_detached_limit(&self, mode: SubagentSpawnMode) -> AgentResult<()> {
        if mode != SubagentSpawnMode::Detached {
            return Ok(());
        }
        let max = self.deps.runtime.max_detached_subagents_per_parent;
        if max == 0 {
            return Ok(());
        }
        let n = self.graph.count_active_detached(&self.parent.run_id)?;
        if n >= max {
            return Err(AgentError::Tool(format!(
                "detached sub-agent limit ({max}) reached for this run"
            )));
        }
        Ok(())
    }

    async fn spawn_child(
        &self,
        req: &SubagentSpawnRequest,
        mode: SubagentSpawnMode,
        parent_call_id: Option<String>,
    ) -> AgentResult<SpawnedChild> {
        subagent_diag(
            &self.deps,
            &self.parent.run_id,
            "subagent_spawn_begin",
            json!({
                "mode": mode.as_str(),
                "kind": req.kind.as_str(),
                "isolation": req.isolation.as_str(),
            }),
        );
        self.check_detached_limit(mode)?;
        let depth = self.check_depth()?;
        let approval_mode = self.child_mode(req.kind)?;
        let resolved = match req.preset_name().as_deref() {
            Some(name) => self.deps.harness.resolve_preset(Some(name))?,
            None if req.kind == SubagentKind::Explore => {
                self.deps.harness.try_resolve_preset("read-only-probe")
            }
            None => None,
        };
        let approval_mode = approval_mode_with_preset(approval_mode, resolved.as_ref())?;
        let budget = self.child_budget(req)?;
        let parent_model = match self.parent.model.read() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        let model = self
            .deps
            .router
            .read()
            .await
            .subagent_model(&parent_model, req.kind);

        let child_id = Uuid::new_v4().to_string();
        let user_prompt = self.build_user_prompt(req, &child_id)?;
        let isolation = req.isolation;
        let (workspace, child_workspace, sandbox_docker) =
            self.prepare_isolation(isolation, &child_id).await?;
        let history = match isolation {
            SubagentIsolation::Fork | SubagentIsolation::ForkWorktree => {
                self.deps.store.load_messages(&self.parent.run_id)?
            }
            _ => Vec::new(),
        };
        let edge = AgentSpawnEdge {
            child_run_id: child_id.clone(),
            parent_run_id: self.parent.run_id.clone(),
            root_run_id: self.parent.root_run_id.clone(),
            depth,
            parent_call_id,
            spawn_mode: mode,
            isolation,
            child_workspace: child_workspace.clone(),
            kind: req.kind,
            description: Some(ui_description(req)),
            task: req.task.clone(),
            status: SubagentJobStatus::Running,
            created_at_ms: now_ms(),
            finished_at_ms: None,
            delivered_at_ms: None,
        };
        let mut hints = ContextHints {
            ui_locale: self.parent.ui_locale.clone(),
            explicit_paths: req.context_paths.clone(),
            ..ContextHints::default()
        };
        hints.explicit_paths.retain(|p| !p.trim().is_empty());

        let parent_expert = self
            .deps
            .store
            .get_run(&self.parent.run_id)
            .ok()
            .map(|r| laji_core::ExpertSelection::from_stored(&r.expert))
            .unwrap_or_default();
        let expert = match req.agent_id() {
            Some(id) => laji_core::ExpertSelection::Id(id),
            None => parent_expert,
        };
        let expert_caps =
            crate::expert_apply::load_expert_capabilities(&expert, &self.parent.mcp_servers)?;
        let mut preset_name = req
            .preset_name()
            .or_else(|| resolved.as_ref().map(|p| p.name.clone()));
        let mut model = model.clone();
        if let Some(ref caps) = expert_caps {
            crate::expert_apply::merge_expert_model_preset(caps, &mut model, &mut preset_name);
        }

        let delegated_expert = req.agent_id().is_some();
        let (child_surface, child_surface_explicit) =
            child_tool_surface_for_spawn(&self.parent, delegated_expert, &expert_caps);

        subagent_diag(
            &self.deps,
            &self.parent.run_id,
            "subagent_spawn_run_scheduling",
            json!({ "child_run_id": &child_id, "depth": depth }),
        );
        spawn_run(
            &self.deps,
            child_id.clone(),
            SpawnSpec {
                workspace: workspace.clone(),
                user_prompt,
                hints,
                budget,
                model,
                approval_mode,
                sandbox_policy: self.parent.sandbox_policy,
                memory_policy: self.parent.memory_policy,
                parent_run_id: Some(self.parent.run_id.clone()),
                fork_from_run_id: None,
                history,
                verify_interrupted_tools: false,
                kind: RunKind::Subagent,
                depth,
                subagent_kind: Some(req.kind),
                preset_name,
                preset: resolved,
                mcp_servers: expert_caps
                    .as_ref()
                    .map(|c| c.mcp_servers.clone())
                    .unwrap_or_else(|| self.parent.mcp_servers.clone()),
                run_mode: 1,
                tool_surface: child_surface,
                tool_surface_explicit: child_surface_explicit,
                sandbox_docker,
                expert,
                expert_caps,
                harness_patch: None,
                schedule_job_id: None,
                extra_tools: Vec::new(),
            },
        )
        .await?;
        subagent_diag(
            &self.deps,
            &child_id,
            "subagent_child_run_created",
            json!({ "parent_run_id": &self.parent.run_id, "mode": mode.as_str() }),
        );
        self.graph.upsert_edge(&edge)?;

        let workspace_root_str = self.parent.workspace.to_string_lossy().into_owned();
        subagent_diag(
            &self.deps,
            &self.parent.run_id,
            "subagent_hook_start",
            json!({ "child_run_id": &child_id, "event": "subagent_start" }),
        );
        run_subagent_hook(
            &self.deps,
            HookEvent::SubagentStart,
            &self.parent.run_id,
            &workspace_root_str,
            &child_id,
            req.kind,
            mode,
            isolation,
            &req.task,
        )
        .await?;
        subagent_diag(
            &self.deps,
            &self.parent.run_id,
            "subagent_hook_done",
            json!({ "child_run_id": &child_id }),
        );

        info!(
            parent = %self.parent.run_id,
            child = %child_id,
            kind = req.kind.as_str(),
            mode = mode.as_str(),
            isolation = isolation.as_str(),
            "sub-agent started"
        );
        let _ = self.side.send(RunSideEvent::SubagentStarted {
            child_run_id: child_id.clone(),
            task: req.task.clone(),
            kind: req.kind,
        });

        Ok(SpawnedChild { child_id })
    }

    async fn prepare_isolation(
        &self,
        isolation: SubagentIsolation,
        child_id: &str,
    ) -> AgentResult<(PathBuf, Option<String>, Option<String>)> {
        match isolation {
            SubagentIsolation::Handoff | SubagentIsolation::Fork => {
                Ok((self.parent.workspace.clone(), None, None))
            }
            SubagentIsolation::Worktree | SubagentIsolation::ForkWorktree => {
                let wt_root = self
                    .parent
                    .workspace
                    .join(&self.deps.runtime.subagent.worktree_dir);
                let path =
                    laji_subagent::worktree::create(&self.parent.workspace, &wt_root, child_id)?;
                Ok((
                    path.clone(),
                    Some(path.to_string_lossy().into_owned()),
                    None,
                ))
            }
            SubagentIsolation::Remote => {
                let backend_id = self.deps.runtime.subagent.remote_backend.trim();
                if backend_id.is_empty() {
                    return Err(AgentError::Tool(
                        "isolation=remote requires [runtime.subagent].remote_backend in config.toml"
                            .into(),
                    ));
                }
                let backend = self
                    .deps
                    .extensions
                    .runtime_backend(backend_id)
                    .ok_or_else(|| {
                        AgentError::Tool(format!("remote backend '{backend_id}' is not registered"))
                    })?;
                let handle = backend
                    .prepare(&RuntimeSpec {
                        backend_id: backend_id.to_string(),
                        workspace_root: self.parent.workspace.to_string_lossy().into_owned(),
                        git_url: None,
                        git_ref: None,
                        egress_allowlist: Vec::new(),
                    })
                    .await?;
                let encoded =
                    encode_remote_workspace(backend_id, &handle.handle_id, &handle.workspace_root);
                let sandbox_docker = handle.docker_container.clone();
                Ok((
                    PathBuf::from(&handle.workspace_root),
                    Some(encoded),
                    sandbox_docker,
                ))
            }
        }
    }

    async fn teardown_isolation(&self, edge: &AgentSpawnEdge) {
        match edge.isolation {
            SubagentIsolation::Worktree | SubagentIsolation::ForkWorktree => {
                if let Some(ref ws) = edge.child_workspace {
                    let wt_path = PathBuf::from(ws);
                    if let Err(e) =
                        laji_subagent::worktree::remove(&self.parent.workspace, &wt_path)
                    {
                        warn!(
                            parent = %self.parent.run_id,
                            child = %edge.child_run_id,
                            error = %e,
                            "worktree teardown failed"
                        );
                    }
                }
            }
            SubagentIsolation::Remote => {
                let Some(ref enc) = edge.child_workspace else {
                    return;
                };
                let Some((enc_backend, handle_id, workspace)) = decode_remote_workspace(enc) else {
                    warn!(
                        child = %edge.child_run_id,
                        raw = %enc,
                        "invalid remote workspace encoding"
                    );
                    return;
                };
                let backend_id = if enc_backend.is_empty() {
                    self.deps.runtime.subagent.remote_backend.trim().to_string()
                } else {
                    enc_backend
                };
                let Some(backend) = self.deps.extensions.runtime_backend(&backend_id) else {
                    return;
                };
                let docker_container = if backend_id == "docker" {
                    Some(handle_id.clone())
                } else {
                    None
                };
                let handle = laji_core::RuntimeHandle {
                    backend_id,
                    handle_id,
                    workspace_root: workspace,
                    docker_container,
                };
                if let Err(e) = backend.teardown(&handle).await {
                    warn!(
                        parent = %self.parent.run_id,
                        child = %edge.child_run_id,
                        error = %e,
                        "remote runtime teardown failed"
                    );
                }
            }
            _ => {}
        }
    }

    fn build_user_prompt(
        &self,
        req: &SubagentSpawnRequest,
        _child_id: &str,
    ) -> AgentResult<String> {
        // 派单包完全由工具入参组装（任务 / 事实 / 约束 / 期望输出）。
        let pack = handoff_pack_from_request(req);
        build_user_prompt(&pack, &req.task).or_else(|e| {
            warn!(error = %e, "handoff user prompt failed; using plain task");
            Ok(req.task.clone())
        })
    }

    async fn wait_child(
        &self,
        child_id: &str,
        rx: &mut tokio::sync::broadcast::Receiver<laji_protocol::v1::RunEvent>,
    ) -> AgentResult<RunStatus> {
        let mut parent_cancel = self.deps.control.cancel.watch(&self.parent.run_id).await;
        loop {
            if self.deps.store.get_run(child_id)?.status.is_terminal() {
                break;
            }
            // Parent `CancelRegistry` entry is removed when the parent run finishes normally.
            // Only cascade when the flag is explicitly `true`, not when the watch sender drops.
            let cancelled = async {
                match parent_cancel.as_mut() {
                    Some(rx) => loop {
                        if *rx.borrow() {
                            return;
                        }
                        if rx.changed().await.is_err() {
                            std::future::pending::<()>().await
                        }
                    },
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                ev = rx.recv() => match ev {
                    Ok(e) if is_terminal(&e) => break,
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
                _ = cancelled => {
                    if parent_cancel
                        .as_ref()
                        .is_some_and(|rx| *rx.borrow())
                    {
                        info!(parent = %self.parent.run_id, child = %child_id, "parent cancelled; cascading to sub-agent");
                        self.deps.control.cancel.cancel(child_id).await;
                    }
                    parent_cancel = None;
                }
                _ = tokio::time::sleep(CHILD_STATUS_POLL) => {
                    if self.deps.store.get_run(child_id)?.status.is_terminal() {
                        break;
                    }
                }
            }
        }
        Ok(self.deps.store.get_run(child_id)?.status)
    }

    /// 子 run 的**最终回复**（最后一条非空 assistant 消息）。
    ///
    /// 它是给父 agent 看的那一行摘要的来源——子任务结论**只有这一条**回流路径。
    fn final_answer(&self, child_id: &str) -> Option<String> {
        self.deps
            .store
            .load_messages(child_id)
            .ok()
            .and_then(|msgs| {
                msgs.into_iter()
                    .rev()
                    .find(|m| m.role == Role::Assistant && !m.content.trim().is_empty())
                    .map(|m| m.content)
            })
    }

    fn summarize(&self, child_id: &str, status: RunStatus) -> String {
        match status {
            RunStatus::Completed => self
                .final_answer(child_id)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "(sub-agent finished without a final answer)".to_string()),
            RunStatus::Cancelled => "sub-agent was cancelled".to_string(),
            _ => {
                let reason = self
                    .deps
                    .store
                    .list_events(child_id, 0)
                    .ok()
                    .and_then(|events| {
                        events.into_iter().rev().find_map(|e| {
                            let v: serde_json::Value =
                                serde_json::from_str(&e.payload_json).ok()?;
                            (v["type"] == "error").then(|| {
                                format!(
                                    "{}: {}",
                                    v["code"].as_str().unwrap_or("error"),
                                    v["message"].as_str().unwrap_or("")
                                )
                            })
                        })
                    })
                    .unwrap_or_else(|| "unknown error".to_string());
                format!("sub-agent failed ({reason})")
            }
        }
    }

    fn outcome_from_store(
        &self,
        child_id: &str,
        mode: SubagentSpawnMode,
    ) -> AgentResult<SubagentOutcome> {
        let status = self.deps.store.get_run(child_id)?.status;
        Ok(SubagentOutcome {
            child_run_id: child_id.to_string(),
            status,
            summary: self.summarize(child_id, status),
            spawn_mode: mode,
        })
    }

    async fn finalize_child(
        &self,
        child_id: &str,
        status: RunStatus,
        mode: SubagentSpawnMode,
    ) -> AgentResult<SubagentOutcome> {
        let edge = self.graph.get_edge(child_id)?;
        if let Some(ref edge) = edge {
            if edge.status.is_terminal() {
                return self.outcome_from_store(child_id, mode);
            }
        }
        let summary = self.summarize(child_id, status);
        let job_status = SubagentJobStatus::from_run_status(status);
        self.graph
            .update_status(child_id, job_status, Some(now_ms()))?;
        if let Some(ref edge) = edge {
            let workspace_root_str = self.parent.workspace.to_string_lossy().into_owned();
            run_subagent_hook(
                &self.deps,
                HookEvent::SubagentStop,
                &self.parent.run_id,
                &workspace_root_str,
                child_id,
                edge.kind,
                edge.spawn_mode,
                edge.isolation,
                &edge.task,
            )
            .await?;
            self.teardown_isolation(edge).await;
        }
        // 子任务结论**不写任何共享状态**：它随 `SubagentOutcome.summary` 作为工具返回值
        // 直接回到父 agent（同步走 `builtin:subagent`，异步走 `builtin:wait_subagent`）。
        if mode == SubagentSpawnMode::Detached {
            self.pending.push(
                &self.parent.run_id,
                PendingSubagentDelivery {
                    child_run_id: child_id.to_string(),
                    summary: summary.clone(),
                    status,
                },
            );
            let finished = RunSideEvent::SubagentFinished {
                child_run_id: child_id.to_string(),
                status,
                summary_len: summary.len() as u32,
            };
            if self.parent_run_accepts_side_events() {
                let _ = self.side.send(finished);
            } else {
                emit_parent_subagent_finished(
                    &self.deps,
                    &self.parent.run_id,
                    child_id,
                    status,
                    summary.len() as u32,
                )
                .await?;
            }
        } else {
            let _ = self.side.send(RunSideEvent::SubagentFinished {
                child_run_id: child_id.to_string(),
                status,
                summary_len: summary.len() as u32,
            });
        }
        Ok(SubagentOutcome {
            child_run_id: child_id.to_string(),
            status,
            summary,
            spawn_mode: mode,
        })
    }

    fn ensure_child_of_parent(&self, child_run_id: &str) -> AgentResult<AgentSpawnEdge> {
        let edge = self
            .graph
            .get_edge(child_run_id)?
            .ok_or_else(|| AgentError::Tool(format!("unknown sub-agent: {child_run_id}")))?;
        if edge.parent_run_id != self.parent.run_id {
            return Err(AgentError::Tool(
                "sub-agent does not belong to this run".into(),
            ));
        }
        Ok(edge)
    }
}

#[async_trait]
impl SubagentService for LoopSubagentService {
    async fn spawn_sync(&self, req: SubagentSpawnRequest) -> AgentResult<SubagentOutcome> {
        let parent_call_id = laji_core::current_run().and_then(|c| c.current_tool_call_id());
        let spawned = self
            .spawn_child(&req, SubagentSpawnMode::Sync, parent_call_id)
            .await?;
        let mut rx = self.deps.bus.subscribe(&spawned.child_id).await;
        let status = self.wait_child(&spawned.child_id, &mut rx).await?;
        self.finalize_child(&spawned.child_id, status, SubagentSpawnMode::Sync)
            .await
    }

    async fn spawn_async(&self, req: SubagentSpawnRequest) -> AgentResult<SubagentOutcome> {
        let parent_call_id = laji_core::current_run().and_then(|c| c.current_tool_call_id());
        let spawned = self
            .spawn_child(&req, SubagentSpawnMode::Detached, parent_call_id)
            .await?;
        let child_id = spawned.child_id.clone();
        let svc = LoopSubagentService {
            deps: self.deps.clone(),
            parent: self.parent.clone(),
            side: self.side.clone(),
            graph: self.graph.clone(),
            pending: self.pending.clone(),
        };
        tokio::spawn(async move {
            let mut rx = svc.deps.bus.subscribe(&child_id).await;
            let status = match svc.wait_child(&child_id, &mut rx).await {
                Ok(s) => s,
                Err(e) => {
                    warn!(child = %child_id, error = %e, "async sub-agent wait failed");
                    RunStatus::Failed
                }
            };
            if let Err(e) = svc
                .finalize_child(&child_id, status, SubagentSpawnMode::Detached)
                .await
            {
                warn!(child = %child_id, error = %e, "async sub-agent finalize failed");
            }
        });
        Ok(SubagentOutcome {
            child_run_id: spawned.child_id,
            status: RunStatus::Executing,
            summary: String::new(),
            spawn_mode: SubagentSpawnMode::Detached,
        })
    }

    async fn wait(&self, child_run_id: &str) -> AgentResult<SubagentOutcome> {
        let edge = self.ensure_child_of_parent(child_run_id)?;
        let status = self.deps.store.get_run(child_run_id)?.status;
        if status.is_terminal() {
            return self.outcome_from_store(child_run_id, edge.spawn_mode);
        }
        let mut rx = self.deps.bus.subscribe(child_run_id).await;
        let status = self.wait_child(child_run_id, &mut rx).await?;
        self.finalize_child(child_run_id, status, edge.spawn_mode)
            .await
    }

    fn list(&self, filter: SubagentListFilter) -> AgentResult<Vec<SubagentJobView>> {
        let edges = self.graph.list_children(&filter.parent_run_id)?;
        Ok(edges
            .into_iter()
            .filter(|e| filter.status.is_none_or(|s| e.status == s))
            .map(SubagentJobView::from)
            .collect())
    }

    async fn cancel(&self, child_run_id: &str) -> AgentResult<()> {
        let edge = self.ensure_child_of_parent(child_run_id)?;
        if edge.status.is_terminal() {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is already {}",
                child_run_id,
                job_status_label(edge.status)
            )));
        }
        self.deps.control.cancel.cancel(child_run_id).await;
        self.graph
            .update_status(child_run_id, SubagentJobStatus::Cancelled, Some(now_ms()))?;
        if let Some(edge) = self.graph.get_edge(child_run_id)? {
            let workspace_root_str = self.parent.workspace.to_string_lossy().into_owned();
            let _ = run_subagent_hook(
                &self.deps,
                HookEvent::SubagentStop,
                &self.parent.run_id,
                &workspace_root_str,
                child_run_id,
                edge.kind,
                edge.spawn_mode,
                edge.isolation,
                &edge.task,
            )
            .await;
            self.teardown_isolation(&edge).await;
        }
        Ok(())
    }

    async fn suspend(&self, child_run_id: &str) -> AgentResult<()> {
        let edge = self.ensure_child_of_parent(child_run_id)?;
        if edge.status.is_terminal() {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is already {}",
                child_run_id,
                job_status_label(edge.status)
            )));
        }
        if edge.status == SubagentJobStatus::Suspended {
            return Ok(());
        }
        if !self.deps.control.suspend.suspend(child_run_id).await {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is not running",
                child_run_id
            )));
        }
        self.graph
            .update_status(child_run_id, SubagentJobStatus::Suspended, None)?;
        Ok(())
    }

    async fn resume(&self, child_run_id: &str) -> AgentResult<()> {
        let edge = self.ensure_child_of_parent(child_run_id)?;
        if edge.status.is_terminal() {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is already {}",
                child_run_id,
                job_status_label(edge.status)
            )));
        }
        if edge.status != SubagentJobStatus::Suspended {
            return Ok(());
        }
        if !self.deps.control.suspend.resume(child_run_id).await {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is not running",
                child_run_id
            )));
        }
        self.graph
            .update_status(child_run_id, SubagentJobStatus::Running, None)?;
        Ok(())
    }

    async fn send(&self, child_run_id: &str, message: &str) -> AgentResult<()> {
        let edge = self.ensure_child_of_parent(child_run_id)?;
        if edge.status.is_terminal() {
            return Err(AgentError::Tool(format!(
                "sub-agent {} is already {}: steer only reaches a running or suspended sub-agent — \
                 spawn a new sub-agent, or send while it is still running",
                child_run_id,
                job_status_label(edge.status)
            )));
        }
        let text = message.trim();
        if text.is_empty() {
            return Err(AgentError::Tool("message must not be empty".into()));
        }
        self.deps
            .subagent_steer
            .push(child_run_id, text.to_string());
        Ok(())
    }
}

fn job_status_label(s: SubagentJobStatus) -> &'static str {
    match s {
        SubagentJobStatus::Pending => "pending",
        SubagentJobStatus::Running => "running",
        SubagentJobStatus::Suspended => "suspended",
        SubagentJobStatus::Completed => "completed",
        SubagentJobStatus::Failed => "failed",
        SubagentJobStatus::Cancelled => "cancelled",
    }
}

fn is_terminal(ev: &laji_protocol::v1::RunEvent) -> bool {
    match &ev.payload {
        Some(Payload::StatusChanged(s)) => matches!(
            ProtoRunStatus::try_from(s.status).unwrap_or(ProtoRunStatus::Unspecified),
            ProtoRunStatus::Completed | ProtoRunStatus::Failed | ProtoRunStatus::Cancelled
        ),
        _ => false,
    }
}

#[cfg(test)]
mod spawn_surface_tests {
    use super::*;
    use laji_core::ToolSurface;

    fn chat_parent() -> ParentInfo {
        ParentInfo {
            run_id: "p".into(),
            root_run_id: "p".into(),
            workspace: PathBuf::from("/tmp"),
            model: Arc::new(RwLock::new(ModelConfig::direct("test", "test", ""))),
            approval_mode: ApprovalMode::Ask,
            sandbox_policy: laji_core::SandboxPolicy::default(),
            memory_policy: laji_core::MemoryMode::Inherit,
            budget: RunBudget::default(),
            deadline: Instant::now(),
            depth: 0,
            mcp_servers: vec![],
            ui_locale: "zh-CN".into(),
            parent_tool_surface: ToolSurface::Chat,
            parent_suppress_repo: true,
        }
    }

    #[test]
    fn chat_parent_generic_subagent_stays_chat() {
        let (s, ex) = child_tool_surface_for_spawn(&chat_parent(), false, &None);
        assert_eq!(s, ToolSurface::Chat);
        assert!(!ex);
    }

    #[test]
    fn chat_parent_expert_without_tool_list_uses_code() {
        let caps = Some(ResolvedExpertCapabilities {
            tool_allowlist: None,
            ..Default::default()
        });
        let (s, ex) = child_tool_surface_for_spawn(&chat_parent(), true, &caps);
        assert_eq!(s, ToolSurface::Code);
        assert!(ex);
    }

    #[test]
    fn chat_parent_expert_web_only_stays_chat() {
        let caps = Some(ResolvedExpertCapabilities {
            tool_allowlist: Some(vec!["builtin:web_search".into()]),
            ..Default::default()
        });
        let (s, ex) = child_tool_surface_for_spawn(&chat_parent(), true, &caps);
        assert_eq!(s, ToolSurface::Chat);
        assert!(!ex);
    }
}
