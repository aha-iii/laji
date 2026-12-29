//! 单轮 tool call 分类、并发批次与串行执行（含 Hook / 审批）。

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::stream::FuturesUnordered;
use futures::StreamExt;
use laji_core::{
    read_tool_artifact_path_from_args, side_harness_origin_label,
    spill_artifact_rel_path_from_reference, spill_call_id_from_artifact_rel_path,
    spill_total_bytes_from_reference, AgentResult, ApprovalMode, ChatMessage, FileChange, HookEvent,
    ModelToolCall, PolicyDecision, PolicyRequest, ResolvedPreset, RunBudget, RunContext, RunPhase,
    Role, RunSideEvent, SandboxPolicy, ToolInvocationResult, ToolKind, CURRENT_RUN, READ_TOOL_ARTIFACT,
};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{SideEvidenceMeta, ToolCallFinished, ToolCallStarted};
use laji_tools::{
    ToolRegistry, ASYNC_SUBAGENT_TOOL, CANCEL_SUBAGENT_TOOL, LIST_SUBAGENTS_TOOL,
    RESUME_SUBAGENT_TOOL, SEND_SUBAGENT_TOOL, SPAWN_SUBAGENT_TOOL, SUBAGENT_TOOL,
    SUSPEND_SUBAGENT_TOOL, WAIT_SUBAGENT_TOOL,
};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tracing::info;

use crate::checkpoint::files_changed_event;
use crate::events::RunEventWriter;
use crate::hooks::{run_tool_hook, HookToolAction};
use crate::mode_flow::is_mode_flow_tool;
use crate::read_content_cache::{ReadContentCache, ReadVersion, VerifiedReads};
use crate::read_overlap::{merge_read_outputs, ReadOverlapPlan};
use crate::session_tool_cache::{
    is_session_cacheable, should_invalidate_session, SessionToolCache,
};
use crate::side_spill::post_process_tool_result;

use super::approval_flow::{await_approval, ApprovalPrompt};
use super::deps::RunDeps;
use super::side_events::handle_side_event;

/// 单个 tool call 的执行方式，由 [`classify_calls`] 在执行前一次算出。
pub(crate) enum CallPlan {
    /// 不执行，直接以该结果回灌（超预算 / 未知工具 / 策略拒绝）；事件仍成对发出。
    Immediate {
        result: ToolInvocationResult,
        terminal: bool,
    },
    /// 只读且策略放行：与相邻的 `Parallel` / `Immediate` 组成一批并发执行。
    Parallel,
    /// 有副作用或需审批：等前一批结束后串行执行；`approval` = 策略要求审批的原因与来源。
    Serial { approval: Option<ApprovalPrompt> },
}

fn is_subagent_control_tool(name: &str) -> bool {
    matches!(
        name,
        SUBAGENT_TOOL
            | ASYNC_SUBAGENT_TOOL
            | SPAWN_SUBAGENT_TOOL
            | WAIT_SUBAGENT_TOOL
            | LIST_SUBAGENTS_TOOL
            | CANCEL_SUBAGENT_TOOL
            | SUSPEND_SUBAGENT_TOOL
            | RESUME_SUBAGENT_TOOL
            | SEND_SUBAGENT_TOOL
    )
}

/// `builtin:run_terminal`：自带 `[tools.shell]` 超时预算，不套通用工具超时。
const RUN_TERMINAL_TOOL_NAME: &str = "builtin:run_terminal";

/// `builtin:run_terminal` 是否需受通用工具超时约束。
fn is_shell_tool(name: &str) -> bool {
    name == RUN_TERMINAL_TOOL_NAME
}

/// 工具调用失败时回灌 / 显示的那行文本（`tool_finished` 的 output）。
///
/// `AgentError::Tool` 的 Display 已经自带 `tool error: `（`laji-core` 的 `#[error("tool error: {0}")]`），
/// 外面再包一层就渲染成 `tool error: tool error: invalid arguments: …` —— 时间线那行 wire 上实测过
/// 一次双前缀。只给本来没有前缀的变体补上，保证「哪一层的错」只出现一次。
fn tool_error_message(e: impl std::fmt::Display) -> String {
    let msg = e.to_string();
    if msg.starts_with("tool error: ") {
        msg
    } else {
        format!("tool error: {msg}")
    }
}

/// 通用工具超时（`[runtime].tool_timeout_secs`）的**适用边界**。
///
/// 只约束「时长不可预测、自身又没有预算」的快速工具（read / grep / 索引 / MCP 等）。
/// 三类工具**不套**通用超时 —— 它们各自有专属预算，外层重复设限只会把正常长任务掐死：
///
/// - **子 agent 控制工具**（`builtin:subagent` / `wait_subagent` / …）：墙钟由
///   `[runtime].subagent_max_wall_seconds` 约束、假死由 stall 看门狗兜底。
///   历史事故：sync 子 agent 正常跑 3 分钟，被 120s 通用超时掐断成
///   `tool timed out after 120s: builtin:subagent`，用户侧表现为「子 agent 卡住」。
/// - **shell**（`builtin:run_terminal`）：自带 `[tools.shell].default_timeout_ms`，
///   且模型可用 `timeout_ms` 显式放宽到 600s；外层再设限会让该参数静默失效。
///
/// - 内置桌面会话自带规划、流空闲、排队和驱动超时。取消和 Run 截止仍有效。
/// `cfg_secs == 0` 表示整体关闭通用超时。
fn generic_tool_timeout(name: &str, cfg_secs: u32) -> Option<Duration> {
    if cfg_secs == 0 || is_subagent_control_tool(name) || is_shell_tool(name) || name == "builtin:computer_use" {
        return None;
    }
    Some(Duration::from_secs(cfg_secs as u64))
}

/// `builtin:update_todos` 在 invoke 里发 `TodosUpdated` 旁路事件；客户端按事件到达序把
/// `todo-started` 行 append 到时间线。它若进并发批次，`fill!()` 会先把同批所有工具的
/// `ToolStarted` 发完，`TodosUpdated` 等它真正执行时才发 —— todo-started 行就落到整批
/// 搜索之后，步骤 bundle 全空，时间线读成「先搜索、后开始待办」（2026-10-20 用户截图）。
/// 该工具近乎零成本，强制串行即可让 `TodosUpdated` 严格落在本批其它工具之前。
fn is_todo_side_event_tool(name: &str) -> bool {
    name == "builtin:update_todos"
}

pub(crate) fn classify_calls(
    run_id: &str,
    workspace_root: &str,
    calls: &[ModelToolCall],
    used_before: u32,
    budget: &RunBudget,
    tools: &ToolRegistry,
    deps: &RunDeps,
    approval_mode: ApprovalMode,
    sandbox_policy: SandboxPolicy,
    // 执行层是否已由内核 / 容器保证工作区写边界
    // （`RunContext::sandbox_capability.fs_write_scoped`）。
    sandbox_fs_isolated: bool,
    preset: Option<&ResolvedPreset>,
) -> Vec<CallPlan> {
    calls
        .iter()
        .enumerate()
        .map(|(i, tc)| {
            if used_before + i as u32 >= budget.max_tool_calls {
                info!(run_id, tool = %tc.name, "tool call skipped: budget reached mid-turn");
                return CallPlan::Immediate {
                    result: denied(format!(
                        "not executed: tool call budget of {} reached", budget.max_tool_calls
                    )),
                    terminal: false,
                };
            }
            let Some(kind) = tools.kind_of(&tc.name) else {
                return CallPlan::Immediate {
                    result: denied(format!(
                        "unknown tool: {}. Available: {}",
                        tc.name,
                        tools.definitions().iter().map(|d| d.name.as_str()).collect::<Vec<_>>().join(", ")
                    )),
                    terminal: false,
                };
            };
            // Session 工具虽标记 ReadOnly，但必须串行走 mode_flow（发 Questions 卡片并等待作答）。
            if is_mode_flow_tool(&tc.name) {
                return CallPlan::Serial { approval: None };
            }
            // update_todos 同理（ReadOnly 但带时序敏感的旁路事件），见 `is_todo_side_event_tool`。
            if is_todo_side_event_tool(&tc.name) {
                return CallPlan::Serial { approval: None };
            }
            let outcome = deps.governance.evaluate_tool(
                &PolicyRequest {
                    tool_name: &tc.name,
                    kind,
                    arguments_json: &tc.arguments_json,
                    mode: approval_mode,
                    sandbox_policy,
                    sandbox_fs_isolated,
                    // 安全域的 Run 级预算与相对路径解析需要这两项。
                    run_id,
                    workspace_root,
                },
                preset,
            );
            match outcome.decision {
                PolicyDecision::Deny(reason) => {
                    info!(run_id, tool = %tc.name, source = %outcome.source, %reason, "tool denied by governance");
                    CallPlan::Immediate {
                        result: denied(format!("denied by {}: {reason}", outcome.source)),
                        terminal: true,
                    }
                }
                PolicyDecision::RequireApproval(reason) => CallPlan::Serial {
                    approval: Some(ApprovalPrompt {
                        reason,
                        source: outcome.source.clone(),
                        risk: outcome.risk.clone(),
                    }),
                },
                PolicyDecision::Allow if kind == ToolKind::ReadOnly && !is_subagent_control_tool(&tc.name) => {
                    CallPlan::Parallel
                }
                PolicyDecision::Allow => CallPlan::Serial { approval: None },
            }
        })
        .collect()
}

type ToolFuture = Pin<Box<dyn Future<Output = (usize, ToolInvocationResult, u32)> + Send>>;

pub(crate) fn visible_tool_results(
    messages: &[ChatMessage],
    calls: &[ModelToolCall],
) -> Arc<HashMap<[u8; 32], String>> {
    let mut visible = HashMap::new();
    if calls.iter().any(|call| call.name == "builtin:read_file") {
        for message in messages.iter().filter(|message| message.role == Role::Tool) {
            if let Some(id) = &message.tool_call_id {
                visible.insert(Sha256::digest(message.content.as_bytes()).into(), id.clone());
            }
        }
    }
    Arc::new(visible)
}

fn visible_read_reference(
    result: ToolInvocationResult,
    visible: &HashMap<[u8; 32], String>,
) -> ToolInvocationResult {
    let hash: [u8; 32] = Sha256::digest(result.output.as_bytes()).into();
    if let Some(id) = visible.get(&hash).filter(|_| result.ok) {
        let output = format!("The cached file lines are in tool result `{id}` above.");
        ToolInvocationResult {
            ok: true,
            output_bytes: output.len() as u32,
            output,
        }
    } else {
        result
    }
}

/// 一轮内工具执行所需的可变状态；把 `writer` 以参数传入，避免与 `side_rx` 同时被借用。
pub(crate) struct ToolExec<'a> {
    pub(crate) run_id: &'a str,
    pub(crate) workspace: &'a Path,
    pub(crate) workspace_key: &'a str,
    pub(crate) workspace_root_str: &'a str,
    pub(crate) session_root: &'a str,
    pub(crate) checkpoint_id: &'a str,
    pub(crate) turn: u32,
    pub(crate) deadline: Instant,
    pub(crate) tools: &'a ToolRegistry,
    pub(crate) deps: &'a RunDeps,
    pub(crate) run_ctx: &'a RunContext,
    pub(crate) approval_mode: ApprovalMode,
    pub(crate) sandbox_policy: SandboxPolicy,
    pub(crate) preset: Option<&'a ResolvedPreset>,
    pub(crate) side_rx: &'a mut mpsc::UnboundedReceiver<RunSideEvent>,
    pub(crate) run_changes: &'a mut Vec<FileChange>,
    /// 本 Run 的取消信号；工具执行期间 race：取消立即返回 denied，不等 timeout 兜底。
    pub(crate) cancel_rx: Option<tokio::sync::watch::Receiver<bool>>,
    /// Set by host governance or the approval flow. Tool output cannot change it.
    pub(crate) terminal_denial: bool,
    pub(crate) verified_reads: &'a Arc<VerifiedReads>,
    pub(crate) visible_tool_results: &'a Arc<HashMap<[u8; 32], String>>,
}

impl ToolExec<'_> {
    /// 审批等待的截止时间：本 Run 墙钟与 `[runtime].approval_timeout_secs` 取较小值。
    ///
    /// 配置 0 = 只用墙钟（旧行为）；配置超过硬上限时按上限（5 分钟）走。
    /// daemon 把这里的剩余秒数随 `ApprovalRequested` 发给界面，也就是待审批卡上的倒计时口径。
    fn approval_deadline(&self) -> Instant {
        let cap = self.deps.runtime.approval_timeout_capped();
        if cap == 0 {
            return self.deadline;
        }
        let secs = cap as u64;
        let capped = Instant::now() + std::time::Duration::from_secs(secs);
        capped.min(self.deadline)
    }

    fn invoke_future(&self, idx: usize, tc: &ModelToolCall) -> ToolFuture {
        self.invoke_future_with_ctx(idx, tc, self.run_ctx.clone())
    }

    /// 与 [`Self::invoke_future`] 同，但用调用方指定的上下文。
    fn invoke_future_with_ctx(
        &self,
        idx: usize,
        tc: &ModelToolCall,
        ctx: RunContext,
    ) -> ToolFuture {
        let tools = self.tools.clone();
        let name = tc.name.clone();
        let args = tc.arguments_json.clone();
        let workspace = self.workspace.to_path_buf();
        let workspace_key = self.workspace_key.to_string();
        let session_root = self.session_root.to_string();
        let call_id = tc.id.clone();
        let cache = self.deps.session_tool_cache.clone();
        let attachments = ctx.attachment_versions.clone();
        let verified_reads = Arc::clone(self.verified_reads);
        let read_cache = self.deps.read_content_cache.clone();
        let visible_tool_results = Arc::clone(self.visible_tool_results);
        let side_spill_limits = self.deps.context.side_spill_limits;
        let confirm_before_edit = self.deps.context.confirm_before_edit;
        // 按工具类别裁剪：控制面子 agent / shell 自带走各自预算（见 `generic_tool_timeout`）。
        let tool_timeout = generic_tool_timeout(&name, self.deps.runtime.tool_timeout_secs);
        let cancel_rx = self.cancel_rx.clone();
        Box::pin(CURRENT_RUN.scope(ctx, async move {
            let kind = tools.kind_of(&name);
            let read_version = if name == "builtin:read_file" {
                ReadVersion::for_args(&workspace, &args)
            } else {
                None
            };
            // A request to re-read an attachment must be able to recover from a
            // stale edit, even when Cite coverage would return "already covered".
            let bypass_cache = name == "builtin:read_file"
                && read_version.as_ref().is_none_or(|v| {
                    attachments.tracks(&v.path)
                        && !verified_reads.matches(v, || {
                            attachments.matches(&v.path, std::fs::read(&v.path).ok().as_deref())
                        })
                });
            if confirm_before_edit {
                if let Some(k) = kind {
                    if let Err(msg) = crate::write_guard::check_write_allowed(
                        &workspace,
                        &cache,
                        &workspace_key,
                        &session_root,
                        &name,
                        k,
                        &args,
                    ) {
                        return (idx, denied(msg), 0);
                    }
                }
            }
            // A cache warmed by a different run has no entry in this run's
            // edit guard. Capture its baseline before exposing the cached page.
            let cached_page = |hit| {
                if let Some(version) = &read_version {
                    if !attachments.tracks(&version.path) {
                        let Ok(bytes) = std::fs::read(&version.path) else {
                            return denied("file unavailable; retry read_file".into());
                        };
                        attachments.record(&version.path, &bytes);
                    }
                    if ReadVersion::for_args(&workspace, &args).as_ref() != Some(version) {
                        return denied("file changed during read; retry read_file".into());
                    }
                }
                visible_read_reference(hit, &visible_tool_results)
            };
            let use_read_cache =
                !bypass_cache && kind.is_some_and(|k| is_session_cacheable(&name, k));
            if use_read_cache {
                if let Some(hit) = cache.get(&workspace_key, &session_root, &name, &args) {
                    info!(tool = %name, session = %session_root, "session tool cache hit");
                    return (idx, cached_page(hit), 0);
                }
            }
            let mut invoke_args = args.clone();
            let mut merge_prefix: Option<String> = None;
            let mut visible_prefix = None;
            if use_read_cache {
                match cache.plan_read_file_overlap(&workspace_key, &session_root, &args) {
                    ReadOverlapPlan::Return(hit) => {
                        info!(tool = %name, session = %session_root, "read overlap cache hit");
                        return (idx, cached_page(hit), 0);
                    }
                    ReadOverlapPlan::Extend { prefix, args_json } => {
                        info!(tool = %name, session = %session_root, "read overlap extend");
                        let hash: [u8; 32] = Sha256::digest(prefix.as_bytes()).into();
                        if let Some(id) = visible_tool_results.get(&hash) {
                            visible_prefix = Some(id);
                        } else {
                            merge_prefix = Some(prefix);
                        }
                        invoke_args = args_json;
                    }
                    ReadOverlapPlan::Proceed => {}
                }
                if invoke_args == args {
                    if let Some(hit) =
                        read_cache.get(&workspace_key, &workspace, &name, &invoke_args)
                    {
                        info!(tool = %name, workspace = %workspace_key, "read content cache hit");
                        return (idx, cached_page(hit), 0);
                    }
                }
            }
            let t0 = Instant::now();
            // 超时与取消在同一个 select 里竞争：
            // - 超时（[runtime].tool_timeout_secs，0 = 关；已按类别裁剪见 `generic_tool_timeout`）
            //   → denied，模型可自我修正；
            // - 取消 → 立即 denied，后续 turn-start 检查把 Run 收敛到 Cancelled 终态，
            //   不再等 timeout 或阻塞工具体自己退出。
            let timed = {
                let name = name.clone();
                let invoke_args = invoke_args.clone();
                let workspace = workspace.clone();
                async move {
                    match tool_timeout {
                        Some(d) => match timeout(d, tools.invoke(&name, &invoke_args, &workspace))
                            .await
                        {
                            Ok(Ok(r)) => Ok(r),
                            Ok(Err(e)) => Err(tool_error_message(e)),
                            Err(_) => Err(format!("tool timed out after {}s: {name}", d.as_secs())),
                        },
                        None => tools
                            .invoke(&name, &invoke_args, &workspace)
                            .await
                            .map_err(tool_error_message),
                    }
                }
            };
            let mut result = match cancel_rx {
                Some(mut crx) => {
                    tokio::select! {
                        biased;
                        r = timed => match r {
                            Ok(r) => r,
                            Err(msg) => denied(msg),
                        },
                        _ = async {
                            loop {
                                if *crx.borrow_and_update() {
                                    return;
                                }
                                if crx.changed().await.is_err() {
                                    std::future::pending::<()>().await;
                                }
                            }
                        } => denied("tool cancelled: run cancelled by user".to_string()),
                    }
                }
                None => match timed.await {
                    Ok(r) => r,
                    Err(msg) => denied(msg),
                },
            };
            if name == "builtin:read_file" && result.ok {
                if let Some(prefix) = merge_prefix {
                    result.output = merge_read_outputs(&prefix, &result.output);
                    result.output_bytes = result.output.len() as u32;
                }
            }
            // Redact external output before either the inline path or the full spill writes it.
            if name == "builtin:run_terminal"
                || name == "builtin:web_fetch"
                || name.starts_with("mcp:")
            {
                if let std::borrow::Cow::Owned(redacted) =
                    laji_security::redact::redact_secrets(&result.output)
                {
                    result.output_bytes = redacted.len() as u32;
                    result.output = redacted;
                }
            }
            result = post_process_tool_result(
                &workspace,
                &session_root,
                &call_id,
                &name,
                side_spill_limits,
                result,
            );
            // Prompt Injection 边界防护：外部网络 / MCP 返回内容显式包裹在不可信数据边界中。
            if result.ok
                && (name == "builtin:web_fetch"
                    || name == "builtin:web_search"
                    || name.starts_with("mcp:"))
            {
                let wrapped =
                    laji_security::prompt_guard::wrap_untrusted_tool_output(&name, &result.output);
                result.output_bytes = wrapped.len() as u32;
                result.output = wrapped;
            }
            let cache_args = if visible_prefix.is_some() {
                &invoke_args
            } else {
                &args
            };
            if let Some(kind) = kind {
                if should_invalidate_session(&name, kind, result.ok) {
                    cache.invalidate_session(&workspace_key, &session_root);
                    read_cache.invalidate_workspace(&workspace_key);
                }
            }
            if name == "builtin:read_file" && result.ok {
                // Cache under the pre-read stamp only. A subsequent change
                // must not associate these bytes with a newer file version.
                if let Some(version) = &read_version {
                    if ReadVersion::for_args(&workspace, &args).as_ref() != Some(version) {
                        return (
                            idx,
                            denied("file changed during read; retry read_file".into()),
                            t0.elapsed().as_millis() as u32,
                        );
                    }
                    cache.put_read(&workspace_key, &session_root, cache_args, version, &result);
                    read_cache.put_read(&workspace_key, cache_args, version, &result);
                }
                cache.record_read_file_overlap(
                    &workspace_key,
                    &session_root,
                    cache_args,
                    &result.output,
                );
                if let Some(id) = visible_prefix {
                    result.output = format!(
                        "Continues earlier file lines in tool result `{id}`.\n{}", result.output
                    );
                    result.output_bytes = result.output.len() as u32;
                }
            }
            (idx, result, t0.elapsed().as_millis() as u32)
        }))
    }

    pub(crate) async fn emit_started(
        &self,
        tc: &ModelToolCall,
        writer: &mut RunEventWriter,
    ) -> AgentResult<()> {
        self.run_ctx.reset_terminal_stream_budget();
        self.run_ctx.set_active_tool_call(Some(&tc.id));
        let preview = if self.tools.kind_of(&tc.name) == Some(ToolKind::Write) {
            match self.tools.get(&tc.name) {
                Some(t) => t
                    .preview(&tc.arguments_json, self.workspace)
                    .await
                    .unwrap_or_default(),
                None => String::new(),
            }
        } else {
            String::new()
        };
        writer
            .emit(Payload::ToolStarted(ToolCallStarted {
                call_id: tc.id.clone(),
                tool_name: tc.name.clone(),
                arguments_json: tc.arguments_json.clone(),
                preview,
                intent: crate::events::tool_intent(&tc.arguments_json).unwrap_or_default(),
            }))
            .await?;
        Ok(())
    }

    /// `ToolFinished` + 该调用产生的 `FilesChanged`。
    ///
    /// 先清空旁路事件：工具在返回前发出的 `TodosUpdated` / `SubagentFinished` 与它的完成
    /// 在同一次 poll 中就绪，`select!` 只能取其一；这里保证它们排在 `ToolFinished` 之前。
    pub(crate) async fn emit_finished(
        &mut self,
        tc: &ModelToolCall,
        result: &ToolInvocationResult,
        duration_ms: u32,
        writer: &mut RunEventWriter,
    ) -> AgentResult<()> {
        self.drain_side_events(writer).await?;
        let side_evidence = side_evidence_for_tool(self.run_ctx, tc, result);
        writer
            .emit(Payload::ToolFinished(ToolCallFinished {
                call_id: tc.id.clone(),
                ok: result.ok,
                output: result.output.clone(),
                output_bytes: result.output_bytes,
                duration_ms,
                side_evidence,
            }))
            .await?;
        self.run_ctx.set_active_tool_call(None);
        let changes = self.run_ctx.take_changes();
        if !changes.is_empty() {
            writer
                .emit(Payload::FilesChanged(files_changed_event(
                    self.checkpoint_id,
                    &changes,
                    false,
                )))
                .await?;
            self.run_changes.extend(changes);
        }
        Ok(())
    }

    /// 连续的只读调用并发执行（上限 `[runtime].max_parallel_tools`），期间同时消费旁路事件，
    /// 并与串行路径一致触发 `PreToolUse` / `PostToolUse` 生命周期 Hook。
    pub(crate) async fn run_parallel_batch(
        &mut self,
        batch: Vec<(usize, &ModelToolCall, &CallPlan)>,
        writer: &mut RunEventWriter,
    ) -> AgentResult<Vec<(usize, ToolInvocationResult)>> {
        let limit = (self.deps.runtime.max_parallel_tools.max(1)) as usize;
        let mut results: Vec<(usize, ToolInvocationResult)> = Vec::with_capacity(batch.len());
        let mut futs: FuturesUnordered<ToolFuture> = FuturesUnordered::new();
        let mut next = 0usize;

        // 按原顺序启动调用直到并发集合满：Immediate 项直接成对发事件，不占并发名额。
        macro_rules! fill {
            () => {
                while futs.len() < limit && next < batch.len() {
                    let (idx, tc, plan) = batch[next];
                    next += 1;
                    self.emit_started(tc, writer).await?;
                    // 让出调度，使 ToolStarted 先到达 UI 再开始耗时/缓存命中执行。
                    tokio::task::yield_now().await;
                    match plan {
                        CallPlan::Immediate { result, terminal } => {
                            self.terminal_denial |= *terminal;
                            self.emit_finished(tc, result, 0, writer).await?;
                            results.push((idx, result.clone()));
                        }
                        _ => {
                            let mut invoke_tc = tc.clone();
                            match run_tool_hook(
                                self.deps,
                                HookEvent::PreToolUse,
                                RunPhase::ToolBatch,
                                self.run_id,
                                self.workspace_root_str,
                                self.turn,
                                &invoke_tc,
                                None,
                                None,
                            )
                            .await?
                            {
                                HookToolAction::Deny(r) => {
                                    self.emit_finished(tc, &r, 0, writer).await?;
                                    results.push((idx, r));
                                    continue;
                                }
                                HookToolAction::ModifyArgs(json) => {
                                    invoke_tc.arguments_json = json;
                                    if let Some(kind) = self.tools.kind_of(&invoke_tc.name) {
                                        let outcome = self.deps.governance.evaluate_tool(
                                            &PolicyRequest {
                                                tool_name: &invoke_tc.name,
                                                kind,
                                                arguments_json: &invoke_tc.arguments_json,
                                                mode: self.approval_mode,
                                                sandbox_policy: self.sandbox_policy,
                                                sandbox_fs_isolated: self
                                                    .run_ctx
                                                    .sandbox_capability
                                                    .fs_write_scoped,
                                                run_id: self.run_id,
                                                workspace_root: self.workspace_root_str,
                                            },
                                            self.preset,
                                        );
                                        if !matches!(outcome.decision, PolicyDecision::Allow) {
                                            self.terminal_denial = true;
                                            let r = denied(format!(
                                                "denied by {} after PreToolUse arg modification in parallel read batch",
                                                outcome.source
                                            ));
                                            self.emit_finished(tc, &r, 0, writer).await?;
                                            results.push((idx, r));
                                            continue;
                                        }
                                    }
                                }
                                HookToolAction::Continue => {}
                            }
                            futs.push(self.invoke_future(idx, &invoke_tc));
                        }
                    }
                }
            };
        }

        fill!();
        while !futs.is_empty() {
            tokio::select! {
                biased;
                Some(ev) = self.side_rx.recv() => {
                    handle_side_event(self.run_id, ev, self.deps, writer).await?;
                }
                Some((idx, result, dur)) = futs.next() => {
                    let tc = batch
                        .iter()
                        .find(|(k, _, _)| *k == idx)
                        .map(|(_, tc, _)| *tc)
                        .expect("index from batch");
                    let _ = run_tool_hook(
                        self.deps,
                        HookEvent::PostToolUse,
                        RunPhase::ToolBatch,
                        self.run_id,
                        self.workspace_root_str,
                        self.turn,
                        tc,
                        Some(result.ok),
                        Some(result.output.as_str()),
                    )
                    .await?;
                    self.emit_finished(tc, &result, dur, writer).await?;
                    results.push((idx, result));
                    fill!();
                }
            }
        }
        self.drain_side_events(writer).await?;
        results.sort_by_key(|(idx, _)| *idx);
        Ok(results)
    }

    /// 写 / 执行类或需审批的调用：先审批（若需要），再单独执行并消费旁路事件。
    pub(crate) async fn run_serial(
        &mut self,
        tc: &ModelToolCall,
        approval: Option<&ApprovalPrompt>,
        writer: &mut RunEventWriter,
    ) -> AgentResult<ToolInvocationResult> {
        self.emit_started(tc, writer).await?;
        tokio::task::yield_now().await;
        let t0 = Instant::now();
        let mut invoke_tc = tc.clone();
        if let Some(prompt) = approval {
            // 预览在进入等待前算好：审批者一看到请求就应看到 diff，而不是再等一轮。
            let preview = match self.tools.get(&tc.name) {
                Some(t) => t
                    .preview(&tc.arguments_json, self.workspace)
                    .await
                    .unwrap_or_default(),
                None => String::new(),
            };
            let (approved, edited_args) = await_approval(
                self.run_id,
                tc,
                prompt,
                preview,
                self.approval_deadline(),
                self.deps,
                writer,
            )
            .await?;
            if !approved {
                self.terminal_denial = true;
                let r = denied(format!(
                    "the user declined to approve this call ({}). Do not retry the same call; explain what you intended or choose another approach.",
                    prompt.reason
                ));
                self.emit_finished(tc, &r, t0.elapsed().as_millis() as u32, writer)
                    .await?;
                return Ok(r);
            }
            if let Some(json) = edited_args {
                invoke_tc.arguments_json = json;
            }
        }
        match run_tool_hook(
            self.deps,
            HookEvent::PreToolUse,
            RunPhase::ToolBatch,
            self.run_id,
            self.workspace_root_str,
            self.turn,
            &invoke_tc,
            None,
            None,
        )
        .await?
        {
            HookToolAction::Deny(r) => {
                self.emit_finished(tc, &r, t0.elapsed().as_millis() as u32, writer)
                    .await?;
                return Ok(r);
            }
            HookToolAction::ModifyArgs(json) => {
                invoke_tc.arguments_json = json;
                // 安全守门：Hook 修改参数后必须重新走治理链，防止插件/工作区 Hook
                // 在审批通过后把安全参数篡改为越界或危险命令。
                if let Some(kind) = self.tools.kind_of(&invoke_tc.name) {
                    let outcome = self.deps.governance.evaluate_tool(
                        &PolicyRequest {
                            tool_name: &invoke_tc.name,
                            kind,
                            arguments_json: &invoke_tc.arguments_json,
                            mode: self.approval_mode,
                            sandbox_policy: self.sandbox_policy,
                            sandbox_fs_isolated: self.run_ctx.sandbox_capability.fs_write_scoped,
                            run_id: self.run_id,
                            workspace_root: self.workspace_root_str,
                        },
                        self.preset,
                    );
                    match outcome.decision {
                        PolicyDecision::Deny(reason) => {
                            self.terminal_denial = true;
                            let r = denied(format!(
                                "denied by {} after PreToolUse arg modification: {reason}",
                                outcome.source
                            ));
                            self.emit_finished(tc, &r, t0.elapsed().as_millis() as u32, writer)
                                .await?;
                            return Ok(r);
                        }
                        PolicyDecision::RequireApproval(reason) => {
                            let new_prompt = ApprovalPrompt {
                                reason,
                                source: outcome.source,
                                risk: outcome.risk,
                            };
                            let preview = match self.tools.get(&invoke_tc.name) {
                                Some(t) => t
                                    .preview(&invoke_tc.arguments_json, self.workspace)
                                    .await
                                    .unwrap_or_default(),
                                None => String::new(),
                            };
                            let (approved, edited_args) = await_approval(
                                self.run_id,
                                &invoke_tc,
                                &new_prompt,
                                preview,
                                self.approval_deadline(),
                                self.deps,
                                writer,
                            )
                            .await?;
                            if !approved {
                                self.terminal_denial = true;
                                let r = denied(format!(
                                    "the user declined to approve modified tool call ({}).",
                                    new_prompt.reason
                                ));
                                self.emit_finished(
                                    tc,
                                    &r,
                                    t0.elapsed().as_millis() as u32,
                                    writer,
                                )
                                .await?;
                                return Ok(r);
                            }
                            if let Some(edited) = edited_args {
                                invoke_tc.arguments_json = edited;
                            }
                        }
                        PolicyDecision::Allow => {}
                    }
                }
            }
            HookToolAction::Continue => {}
        }
        let result = self.run_invocation(&invoke_tc, writer).await?;
        self.drain_side_events(writer).await?;
        let _ = run_tool_hook(
            self.deps,
            HookEvent::PostToolUse,
            RunPhase::ToolBatch,
            self.run_id,
            self.workspace_root_str,
            self.turn,
            tc,
            Some(result.ok),
            Some(&result.output),
        )
        .await?;
        // 时长含审批等待：用户看到的是「这次调用从发起到结束花了多久」。
        self.emit_finished(tc, &result, t0.elapsed().as_millis() as u32, writer)
            .await?;
        Ok(result)
    }

    /// 执行一次已通过审批的调用，并旁路消费子 agent 事件。
    async fn run_invocation(
        &mut self,
        invoke_tc: &ModelToolCall,
        writer: &mut RunEventWriter,
    ) -> AgentResult<ToolInvocationResult> {
        let ctx = self.run_ctx.clone();
        self.run_invocation_with_ctx(invoke_tc, ctx, writer).await
    }

    async fn run_invocation_with_ctx(
        &mut self,
        invoke_tc: &ModelToolCall,
        ctx: RunContext,
        writer: &mut RunEventWriter,
    ) -> AgentResult<ToolInvocationResult> {
        let fut = self.invoke_future_with_ctx(0, invoke_tc, ctx);
        let (_, result, _) = if is_subagent_control_tool(&invoke_tc.name) {
            // sync 子 agent 在工具 future 内 long-poll；单独 task 跑工具，本 task 持续消费 side，
            // 否则 SubagentStarted/Finished 会堆在 channel 里直到 tool_finished。
            let mut join = tokio::spawn(fut);
            loop {
                tokio::select! {
                    biased;
                    Some(ev) = self.side_rx.recv() => {
                        handle_side_event(self.run_id, ev, self.deps, writer).await?;
                    }
                    joined = &mut join => {
                        break joined.map_err(|e| {
                            laji_core::AgentError::Other(format!("subagent tool task join: {e}"))
                        })?;
                    }
                }
            }
        } else {
            let mut fut = std::pin::pin!(fut);
            loop {
                tokio::select! {
                    biased;
                    Some(ev) = self.side_rx.recv() => {
                        handle_side_event(self.run_id, ev, self.deps, writer).await?;
                    }
                    (_, r, dur) = fut.as_mut() => break (0, r, dur),
                }
            }
        };
        self.drain_side_events(writer).await?;
        Ok(result)
    }

    async fn drain_side_events(&mut self, writer: &mut RunEventWriter) -> AgentResult<()> {
        while let Ok(ev) = self.side_rx.try_recv() {
            handle_side_event(self.run_id, ev, self.deps, writer).await?;
        }
        Ok(())
    }
}

fn side_evidence_for_tool(
    run_ctx: &RunContext,
    tc: &ModelToolCall,
    result: &ToolInvocationResult,
) -> Option<SideEvidenceMeta> {
    if !result.ok {
        return None;
    }
    if result.output.contains("[side output persisted") {
        let origin_label =
            side_harness_origin_label(&tc.name, &tc.arguments_json).unwrap_or_default();
        if !origin_label.is_empty() {
            run_ctx.record_side_spill_origin(&tc.id, &origin_label);
        }
        let artifact_rel_path =
            spill_artifact_rel_path_from_reference(&result.output).unwrap_or_default();
        let total_bytes =
            spill_total_bytes_from_reference(&result.output).unwrap_or(result.output_bytes);
        return Some(SideEvidenceMeta {
            bundle_id: tc.id.clone(),
            artifact_rel_path,
            total_bytes,
            origin_label,
        });
    }
    if tc.name == READ_TOOL_ARTIFACT {
        let rel = read_tool_artifact_path_from_args(&tc.arguments_json)?;
        let spill_call = spill_call_id_from_artifact_rel_path(&rel)?;
        let origin_label = run_ctx.lookup_side_spill_origin(&spill_call)?;
        return Some(SideEvidenceMeta {
            bundle_id: spill_call,
            artifact_rel_path: rel,
            total_bytes: 0,
            origin_label,
        });
    }
    None
}

pub(crate) fn denied(msg: String) -> ToolInvocationResult {
    ToolInvocationResult {
        output_bytes: msg.len() as u32,
        output: msg,
        ok: false,
    }
}

#[cfg(test)]
mod timeout_tests {
    use super::*;

    /// 回归：子 agent 控制工具必须豁免通用超时。
    /// 事故现场：父 Run 同步等子 agent，`tool_finished` 报
    /// `tool timed out after 120s: builtin:subagent`，子 Run 随后被取消。
    #[test]
    fn control_plane_tools_are_exempt() {
        for name in [
            "builtin:subagent",
            "builtin:async_subagent",
            "builtin:spawn_subagent",
            "builtin:wait_subagent",
            "builtin:list_subagents",
            "builtin:cancel_subagent",
            "builtin:suspend_subagent",
            "builtin:resume_subagent",
            "builtin:send_subagent",
        ] {
            assert_eq!(
                generic_tool_timeout(name, 120),
                None,
                "{name} 自带走 subagent_max_wall_seconds + stall 看门狗，不能被通用超时掐断"
            );
        }
    }

    /// 回归：shell 自带 `[tools.shell].default_timeout_ms` 且模型可传 `timeout_ms`(≤600s)，
    /// 外层通用超时会让显式长超时静默失效。
    #[test]
    fn shell_tool_is_exempt() {
        assert_eq!(generic_tool_timeout("builtin:run_terminal", 120), None);
    }

    #[test]
    fn desktop_driver_owns_its_deadlines() {
        assert_eq!(generic_tool_timeout("builtin:computer_use", 120), None);
        assert_eq!(generic_tool_timeout("mcp:other:computer_use", 120), Some(Duration::from_secs(120)));
    }

    #[test]
    fn plain_tools_keep_the_generic_budget() {
        assert_eq!(
            generic_tool_timeout("builtin:grep", 120),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            generic_tool_timeout("mcp:github:search", 30),
            Some(Duration::from_secs(30))
        );
    }

    #[test]
    fn zero_disables_the_generic_budget() {
        assert_eq!(generic_tool_timeout("builtin:grep", 0), None);
    }

    /// 回归：wire 上出现过 `tool error: tool error: invalid arguments: …`（截图实测）。
    /// `AgentError::Tool` 的 Display 已经带过一层，外层不许再包。
    #[test]
    fn tool_error_prefix_is_not_duplicated() {
        let tool = laji_core::AgentError::Tool("invalid arguments: expected `,` or `}`".into());
        assert_eq!(
            tool_error_message(tool),
            "tool error: invalid arguments: expected `,` or `}`"
        );
        assert_eq!(
            tool_error_message(laji_core::AgentError::PathEscape("../x".into())),
            "tool error: path escapes workspace: ../x"
        );
    }
}
