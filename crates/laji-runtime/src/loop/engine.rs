//! Agent Loop 主编排：`execute_run` / `execute_run_impl`（Turn 循环）。

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use laji_context::injection;
use laji_context::{
    build_initial_messages, envelope_static_text_for_profile, hints_request_workspace_context,
    is_dynamic_context_message, is_media_only_turn, media_plane::MediaPlaneOptions, normalize_explicit_paths,
    slim_tool_definitions, ChatSurfacePolicy, PromptOptions, PROMPT_PROFILE_TOOL_LOOP,
    PROMPT_PROFILE_USER_FINAL,
};
use laji_core::MediaKind;
use laji_core::{
    is_model_tool_schema_error, memory::project_memory_path, AgentError, AgentResult, ApprovalMode,
    ChatMessage, FileChange, HookEvent, IntentRouteInput, IntentRouteTier, ModelChunk, ModelConfig,
    ModelLogContext, ModelToolCall, RunContext, RunKind, RunModelStage, RunPhase, RunSideEvent,
    RunStatus, SandboxPolicy, ToolCallRecord, ToolDefinition, ToolInvocationResult, ToolKind,
    MODEL_LOG_CTX,
};
use laji_intent::clarification_messages;
use laji_media::classify_path;
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{
    AssistantDelta, BudgetLimitKind, BudgetLimitReached, DeltaKind, IntentRouted, MemoryWritten,
    ModelFallback, QueryClarificationRequested, QueryRefined, ReasoningFinished, RunMetrics,
    RunStatus as ProtoRunStatus, ToolArgsStreaming,
};
use laji_tools::ASK_QUESTIONS_TOOL;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::checkpoint::{aggregate_changes, checkpoint_label, files_changed_event};
use crate::compaction::{
    dedupe_repeated_readonly_calls, is_context_overflow_error_message, snip_zombie_readonly_chains,
    CompactionPipeline,
    MilestoneCompactState,
};
use crate::events::RunEventWriter;
use crate::hooks::{run_lifecycle_hook, runner_for_workspace};
use crate::media_turn;
use crate::mode_flow::handle_ask_questions;
use crate::plan::{
    assistant_text_invites_user_clarification, extract_plan, normalize_plan_for_proposal,
    plan_has_heading, plan_proposal_nudge, todos_have_open_work, EXECUTION_CLARIFY_FAIL,
    EXECUTION_CLARIFY_NUDGE, MAX_EXECUTION_CLARIFY_NUDGES, MAX_OPEN_TODO_CONTINUE_NUDGES,
    MAX_PLAN_CLARIFY_NUDGES, OPEN_TODO_CONTINUE_NUDGE,
    PLAN_CLARIFY_FAIL, PLAN_CLARIFY_NUDGE,
};

use super::approval_flow::finish_cancelled;
use super::context::{
    apply_pre_compact_report, emit_context_breakdown, emit_pruned_tool_events,
    merge_continuation_context, resolve_surface_messages, sanitize_recalled_facts, try_compact_run_context,
};
use super::deps::{RunDeps, RunRequest};
use super::model::{
    decide_fallback, model_error_message, model_tool_definitions, router_read, try_exclude_tool_on_schema_error,
    FallbackDecision, FallbackState, RunUsage,
};
use super::plan_flow::{resolve_plan, run_external_plan, PlanContext, PlanFlowOutcome};
use super::tool_exec::{classify_calls, visible_tool_results, CallPlan, ToolExec};

/// 执行一次 Run 直到完成、失败、取消或 budget 耗尽。
///
/// 返回值语义：
/// - `Ok(())`：状态已置为 `Completed`；
/// - `Err(Cancelled)`：状态已置为 `Cancelled`，调用方**不得**再改为 Failed；
/// - 其它 `Err`：状态尚未终结，调用方负责标记 `Failed` 并发 `RunError`。
pub async fn execute_run(
    run_id: &str,
    req: RunRequest,
    deps: RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<()> {
    let log_ctx = ModelLogContext {
        session_root: req.session_root.clone(),
        run_id: run_id.to_string(),
    };
    let backend_id = if req.verify_interrupted_tools {
        laji_core::DEFAULT_LOOP_BACKEND.to_string()
    } else {
        deps.harness.resolve_loop_backend_id(req.preset.as_ref())
    };
    let backend = deps.harness.loop_backend(&backend_id).unwrap_or_else(|| {
        deps.harness
            .loop_backend(laji_core::DEFAULT_LOOP_BACKEND)
            .expect("standard loop backend registered")
    });
    // 登记进度心跳：独立看门狗据此判断「这个 Run 多久没动静了」。
    // 阶段标签让预算按阶段收窄（turn_start 用 turn_start_timeout_secs，其余用
    // run_stall_timeout_secs），见 `crate::watchdog`。
    crate::watchdog::begin(run_id);
    crate::watchdog::stage(run_id, "turn_start");
    let out = MODEL_LOG_CTX
        .scope(log_ctx, backend.execute(run_id, req, deps, writer))
        .await;
    crate::watchdog::end(run_id);
    out
}
pub(crate) async fn execute_run_impl(
    run_id: &str,
    req: RunRequest,
    deps: RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<()> {
    let RunRequest {
        workspace,
        user_prompt,
        mut hints,
        mut budget,
        mut model,
        mut approval_mode,
        mut sandbox_policy,
        mut memory_policy,
        mut history,
        is_continuation,
        verify_interrupted_tools,
        kind,
        depth,
        subagent_kind,
        session_root,
        preset,
        mut mcp_servers,
        run_mode,
        tool_surface,
        tool_surface_explicit,
        sandbox_docker,
        mut expert,
        mut expert_caps,
        harness_patch,
        schedule_job_id,
    } = req;
    let unattended_scheduled = schedule_job_id
        .as_ref()
        .is_some_and(|id| !id.trim().is_empty());
    let mut deps = deps;
    if let Some(ref patch) = harness_patch {
        if let Some(v) = patch.auto_route_general {
            deps.context.intent_routing.auto_route_general = v;
        }
    }
    if verify_interrupted_tools {
        deps.hooks = Arc::new(crate::HookRunner::default());
        let safe_tools = crate::run_continue::RECOVERY_READ_TOOLS
            .iter()
            .map(|name| (*name).to_string())
            .collect::<Vec<_>>();
        deps.tools = deps.tools.intersect_tool_names(&safe_tools);
    } else {
        deps.hooks = Arc::new(runner_for_workspace(deps.hooks.as_ref(), &workspace));
    }
    let requested_tool_surface = tool_surface;
    const RUN_MODE_INLINE: i32 = 2;
    let run_mode = if run_mode == 0 { 1 } else { run_mode };
    let inline_mode = run_mode == RUN_MODE_INLINE;
    if inline_mode {
        budget.max_tool_calls = if budget.max_tool_calls == 0 {
            5
        } else {
            budget.max_tool_calls.min(5)
        };
        budget.max_turns = if budget.max_turns == 0 {
            2
        } else {
            budget.max_turns.min(2)
        };
    }
    let workspace_key = workspace.to_string_lossy().into_owned();
    let started = Instant::now();
    let deadline = started + Duration::from_secs(budget.max_wall_seconds as u64);
    if model.max_output_tokens == 0 {
        model.max_output_tokens = budget.max_output_tokens;
    }
    // 「模式降级」的**唯一**发生地（实现见文件末尾 `reduce_approval_mode`）。
    // 下游（prompt 装配、policy 判定、工具面裁剪）拿到的一律是**本 Run 实际生效的模式** ——
    // 只喂 prompt 而不喂工具面，会出现"提示词自称 Auto/write=allow、工具却是只读"的自相矛盾。
    let mut effective_approval_mode = reduce_approval_mode(approval_mode, unattended_scheduled);
    let mut plan_mode = effective_approval_mode == ApprovalMode::Plan;
    let mut debug_mode = effective_approval_mode == ApprovalMode::Debug;
    let mut ask_mode = effective_approval_mode == ApprovalMode::Ask;
    let mut readonly_mode = effective_approval_mode == ApprovalMode::ReadOnly;
    normalize_explicit_paths(&workspace, &mut hints);
    crate::cite_coverage::seed_from_hints(
        &deps.session_tool_cache,
        &workspace,
        &workspace_key,
        &session_root,
        &hints,
        deps.context_budget.attachment_file_chars,
        deps.context_budget.selections_chars,
    );

    // --- 意图路由：query_refine → route_intent → effective tool surface（在工具快照之前）---
    // refine 是一次真实的模型调用（可能几十秒且中途无事件）：按 model 阶段计预算，
    // 否则会被 turn_start 阶段预算误判为假死。
    crate::watchdog::stage(run_id, "model");
    let allow_clarify = deps.context.query_refine_clarify
        && !plan_mode
        && depth == 0
        && !unattended_scheduled
        && !verify_interrupted_tools;
    let refine_cfg = router_read(&deps).await.query_refine_model(&model);
    let refine_model = if depth > 0 || kind == RunKind::Subagent || verify_interrupted_tools {
        None
    } else if injection::skip_query_refine_llm(deps.context.injection_mode) {
        None
    } else {
        refine_cfg
            .as_ref()
            .map(|cfg| (deps.model_client.as_ref(), cfg))
    };
    // Validate inherited context against the new envelope before it can reach any model.
    let refine_history = laji_context::omit_dynamic_context_messages(&history);
    let refined = laji_core::ports::model_log::MODEL_CALL_KIND
        .scope("query_refinement", deps.query_refiner.refine(
            &user_prompt, &hints, &refine_history, refine_model, allow_clarify,
        ))
        .await?;

    let media_only_turn = is_media_only_turn(&user_prompt, &hints);
    let route = deps.intent_router.route(&IntentRouteInput {
        requested_surface: requested_tool_surface,
        user_prompt: &user_prompt,
        has_workspace_context: hints_request_workspace_context(&hints),
        media_only_turn,
        refine_intent: &refined.intent,
        refined_by_model: refined.refined_by_model,
        plan_mode,
        subagent_depth: depth,
        client_surface_explicit: tool_surface_explicit,
        config: &deps.context.intent_routing,
    });
    let tool_surface = route.effective_surface;
    let zero_tool_surface = route.suppress_repo_tools;
    // 伙伴面：词面由 `laji-system-prompt::companion` 整份产出，工具面按 `COMPANION_TOOL_NAMES` 求交。
    // 这里只判定一次，之后 prompt 与工具表都读这个布尔（单一真相源）。
    let companion_surface = tool_surface.is_companion();

    // 工具能力：Session（澄清/模式）+ Repo（按 Surface/Mode）+ MCP；见 run_capabilities.rs。
    let can_spawn = !verify_interrupted_tools && depth < deps.runtime.max_subagent_depth;
    let mut auto_mode = effective_approval_mode == ApprovalMode::Auto;
    let (mut tool_allowlist, mut mcp_disabled) =
        crate::expert_apply::expert_run_tools_fields(&expert_caps);
    // 行为提示（todo 等）先裁决一次，产物既用于本函数后文构造工具表，也原样传给
    // `prompt_opts.hints` —— 单一决策点，见 `laji_core::domain::hint` 模块注释。
    let mut hint_decisions =
        crate::run_capabilities::resolve_hints(&deps.hints_config, tool_allowlist.as_deref());
    // 工具表随「审批模式 / 沙箱」变化重建：首次装配、Plan 批准续跑与用户热切换（SetPolicy）
    // 共用这一份参数。之前是三处拷贝，任何新字段漏改一处就会
    // 出现「模式变了、工具面没变」的两套真相源，因此收成一个局部宏。
    macro_rules! resolve_tools_now {
        () => {
            crate::run_capabilities::resolve_run_tools(
                crate::run_capabilities::ResolveRunToolsInput {
                    snapshot: {
                        let snapshot = deps.tools.snapshot();
                        #[cfg(windows)]
                        let snapshot = crate::desktop_windows::select(snapshot, &user_prompt);
                        snapshot
                    },
                    approval_mode: effective_approval_mode,
                    tool_surface,
                    plan_mode,
                    auto_mode,
                    inline_mode,
                    injection_mode: deps.context.injection_mode,
                    preset: preset.clone(),
                    mcp_servers: mcp_servers.clone(),
                    chat_surface: deps.context.chat_surface.clone(),
                    tools: deps.tools_config.clone(),
                    hints: hint_decisions.clone(),
                    can_spawn,
                    tool_allowlist: tool_allowlist.clone(),
                    mcp_disabled,
                    unattended_scheduled,
                },
            )
        };
    }
    // 记忆「off」时从工具表移除的写入类工具名（与轮次边界共用一份）。
    fn memory_tool_names() -> Vec<String> {
        [
            laji_tools::REMEMBER_TOOL,
            laji_tools::FORGET_MEMORY_TOOL,
            laji_tools::CORRECT_MEMORY_TOOL,
        ]
        .iter()
        .map(|s| (*s).to_string())
        .collect()
    }
    let mut tools = resolve_tools_now!();
    // 记忆「off」：写入类记忆工具不暴露（与轮次边界同一道门）。
    if !memory_policy.allows_writes() {
        tools = tools.without_tool_names(&memory_tool_names());
    }
    if let Some(ref caps) = expert_caps {
        if let laji_core::ExpertSelection::Id(id) = &expert {
            crate::expert_apply::ensure_expert_tools_non_empty(
                id,
                caps,
                tools.definitions().len(),
            )?;
        }
    }
    let mut tool_defs = model_tool_definitions(&tools);
    let mut excluded_tools: HashSet<String> = HashSet::new();

    deps.store.update_run_status(run_id, RunStatus::Executing)?;
    writer.status(ProtoRunStatus::Executing).await?;
    let workspace_root_str = workspace.to_string_lossy().into_owned();
    run_lifecycle_hook(
        &deps,
        HookEvent::RunStart,
        RunPhase::Initializing,
        run_id,
        &workspace_root_str,
        0,
    )
    .await?;

    // Run 开始即建 checkpoint：写类工具通过 task-local RunContext 把修改前内容快照进去。
    // 建不出 checkpoint 就不允许写文件（Run 失败），否则回滚承诺落空。
    let checkpoint_id =
        deps.checkpoints
            .begin(run_id, &workspace, &checkpoint_label(&user_prompt))?;
    let (side_tx, mut side_rx) = mpsc::unbounded_channel::<RunSideEvent>();
    let mut run_ctx = RunContext::new(
        run_id.to_string(),
        checkpoint_id.clone(),
        deps.checkpoints.clone(),
    )
    .with_side_events(side_tx.clone())
    // 工具级中断通道随 Run 建立：CancelTool 到达时由工具侧按 call_id 过滤。
    .with_tool_interrupt(deps.tool_cancel.register(run_id).await)
    .with_memory_store(deps.memory.clone());
    let root_run_id = crate::orchestrator::resolve_root_run_id(deps.store.as_ref(), run_id)?;
    if !hints.ide_bridge_url.trim().is_empty() {
        run_ctx = run_ctx.with_ide_bridge(hints.ide_bridge_url.clone());
    }
    run_ctx = run_ctx.with_stream_limits(deps.runtime.stream_limits());
    run_ctx = run_ctx.with_media(model.supports_vision, deps.context.media.to_limits());
    let (desktop_usage_tx, mut desktop_usage_rx) = mpsc::unbounded_channel();
    let desktop_enabled = tools.get("builtin:computer_use").is_some()
        || (cfg!(windows) && tools.get("mcp:pet-hands:screen").is_some());
    if desktop_enabled {
        let router = router_read(&deps).await;
        run_ctx.desktop_observer = crate::desktop::observer(
            deps.model_client.clone(), router.profile("desktop-fast"), &model,
            run_ctx.media_limits, Some(desktop_usage_tx),
        );
    }
    // 执行层隔离对**主 Run 与子 Run 同时生效**。此前这段被 `kind == Subagent` 包住，
    // 主 Run 因此没有任何内核边界，配了沙箱也不生效。
    // 子 Run 可用 `[runtime.subagent].sandbox` 覆盖；留空即继承主档。
    let subagent_override =
        kind == laji_core::RunKind::Subagent && !deps.runtime.subagent.sandbox.trim().is_empty();
    let sandbox_configured = if subagent_override {
        deps.runtime.subagent.sandbox.as_str()
    } else {
        deps.runtime.sandbox.as_str()
    };
    // 会话级临时目录：用户在 composer 里显式扩的可写根，与配置里的额外可写目录同等对待。
    // 两者都只在工作区档生效——裸的 extra_writable 会被完全权限档整块摘掉。
    let mut sandbox_extra_writable = deps.runtime.sandbox_extra_writable_paths();
    for root in laji_core::declared_write_roots(&workspace) {
        if !sandbox_extra_writable.contains(&root) {
            sandbox_extra_writable.push(root);
        }
    }
    let mut sandbox = deps.sandbox_port.decide(
        sandbox_configured,
        &workspace,
        sandbox_docker.as_deref(),
        &sandbox_extra_writable,
    );
    apply_sandbox_policy(&mut sandbox, sandbox_policy);
    // 能力声明必须带下去：策略层靠它区分「内核在挡」与「只能靠审批」。
    run_ctx = run_ctx
        .with_sandbox_bwrap(sandbox.bwrap)
        .with_sandbox_net_isolated(sandbox.bwrap && sandbox_policy.gates_network_tools())
        .with_sandbox_windows_job(sandbox.windows_job)
        .with_sandbox_windows_confine(sandbox.windows_confined)
        .with_sandbox_docker(sandbox.docker_container.or_else(|| sandbox_docker.clone()))
        .with_sandbox_seatbelt(sandbox.seatbelt_profile.clone())
        .with_sandbox_extra_writable(sandbox_extra_writable.clone())
        .with_sandbox_capability(sandbox.capability);
    run_ctx.unrestricted_fs = sandbox_policy.effective() == SandboxPolicy::Unrestricted;
    let mut fallback = FallbackState {
        consecutive_failures: 0,
        current: Arc::new(std::sync::RwLock::new(model.clone())),
    };
    if can_spawn {
        run_ctx = run_ctx.with_subagent_spawner(Arc::new(crate::subagent::LoopSubagentService {
            deps: deps.clone(),
            parent: crate::subagent::ParentInfo {
                run_id: run_id.to_string(),
                root_run_id: root_run_id.clone(),
                workspace: workspace.clone(),
                model: fallback.current.clone(),
                approval_mode: effective_approval_mode,
                sandbox_policy,
                memory_policy,
                budget: budget.clone(),
                deadline,
                depth,
                mcp_servers: mcp_servers.clone(),
                ui_locale: hints.ui_locale.clone(),
                parent_tool_surface: tool_surface,
                parent_suppress_repo: zero_tool_surface,
            },
            side: side_tx,
            graph: deps.agent_graph.clone(),
            pending: deps.subagent_pending.clone(),
        }));
    }
    let mut run_changes: Vec<FileChange> = Vec::new();
    let mut total_usage = RunUsage::default();

    if let (Some(usage), Some(cfg)) = (refined.usage.as_ref(), refine_cfg.as_ref()) {
        let cost = router_read(&deps).await.cost_micros(cfg, usage);
        total_usage.record(run_id, &deps, cfg, usage, cost, "query_refinement");
    }

    writer
        .emit(Payload::QueryRefined(QueryRefined {
            search_queries: refined.search_queries.clone(),
            intent: if route.intent.as_str().is_empty() {
                refined.intent.clone()
            } else {
                route.intent.as_str().to_string()
            },
            by_model: refined.refined_by_model,
        }))
        .await?;

    writer
        .emit(Payload::IntentRouted(IntentRouted {
            // 请求面如实上报：Auto / Unspecified 用 as_str() 会显示成 "code"，误导排查。
            requested_surface: match route.requested_surface {
                laji_core::ToolSurface::Auto => "auto".to_string(),
                laji_core::ToolSurface::Unspecified => "unspecified".to_string(),
                other => other.as_str().to_string(),
            },
            effective_surface: route.effective_surface.as_str().to_string(),
            intent: route.intent.as_str().to_string(),
            tier: intent_route_tier_to_proto(route.tier) as i32,
            reasons: route.reasons.iter().map(|r| (*r).to_string()).collect(),
            suppress_repo_tools: route.suppress_repo_tools,
        }))
        .await?;

    // 轮次开始准备段（记忆同步 → 检索 → 提示词）：健康值约 0.2s，却出现过「子 Run 创建后
    // 永远停在 EXECUTING」的现场（无事件、无模型请求、无审批）。这里补上两件事：
    // 1) 阶段诊断写入 audit.jsonl：卡住时最后一个 phase 就是卡住的位置；
    // 2) **共享墙钟**（`[runtime].turn_start_timeout_secs`，0 = 不超时）：所有阶段共用
    //    同一个 deadline，且每个阻塞步骤都经 `laji_core::blocking` 离开 async worker ——
    //    这样超时才是**真的可执行**的（同步阻塞留在 worker 上时 timeout 永远不触发，
    //    2026-10-04 事故根因）。超时让 Run 带 stage 失败，而不是静默卡住。
    let turn_start_secs = deps.runtime.turn_start_timeout_secs;
    let turn_start_deadline = (turn_start_secs > 0).then(|| {
        std::time::Instant::now() + std::time::Duration::from_secs(turn_start_secs as u64)
    });
    let remaining = |deadline: Option<std::time::Instant>| -> std::time::Duration {
        match deadline {
            Some(d) => d
                .saturating_duration_since(std::time::Instant::now())
                .max(std::time::Duration::from_millis(1)),
            None => std::time::Duration::ZERO,
        }
    };
    let turn_start_diag = |phase: &str| {
        if let Some(audit) = deps.audit.as_ref() {
            audit.record_diagnostic(run_id, phase, serde_json::json!({}));
        }
    };
    turn_start_diag("turn_start_begin");
    let search_queries = if route.suppress_repo_tools {
        Vec::new()
    } else {
        refined.search_queries.clone()
    };
    let repo_map_keywords = if route.suppress_repo_tools {
        Vec::new()
    } else {
        refined.repo_map_keywords(&user_prompt)
    };

    let bind_intent = if route.intent.as_str().is_empty() {
        refined.intent.clone()
    } else {
        route.intent.as_str().to_string()
    };
    turn_start_diag("turn_start_memory_sync");
    // sync_workspace 是同步 SQLite 导入：必须走阻塞边界，否则占死 worker 线程
    // （历史上表现为 Run 停在 EXECUTING 11 分钟零事件）。超时/失败都只 warn ——
    // 记忆同步是尽力而为，不该失败整个 Run。
    if !verify_interrupted_tools && memory_policy.allows_writes() {
        let memory = deps.memory.clone();
        let workspace_key = workspace_key.clone();
        let memory_path = project_memory_path(&workspace);
        let sync_secs = deps.runtime.memory_sync_timeout_secs;
        let sync_limit = match (sync_secs > 0, turn_start_deadline) {
            (true, Some(_)) => {
                remaining(turn_start_deadline).min(std::time::Duration::from_secs(sync_secs as u64))
            }
            (true, None) => std::time::Duration::from_secs(sync_secs as u64),
            // 0 = 不单独限时，但仍受整体 deadline 约束。
            (false, _) => remaining(turn_start_deadline),
        };
        match laji_core::blocking::run_within("turn_start.memory_sync", sync_limit, move || {
            memory.sync_workspace(&workspace_key, &memory_path)
        })
        .await
        {
            Some(Ok(())) => {}
            Some(Err(e)) => warn!(run_id, error = %e, "memory sync failed"),
            None => warn!(run_id, "memory sync timed out; continuing without it"),
        }
    }
    turn_start_diag("turn_start_context_sources");
    // 进入上下文装配：看门狗据此套用 turn_start 阶段的预算。
    crate::watchdog::stage(run_id, "turn_start");
    let retrieve = deps.context.sources(
        &workspace,
        &workspace_key,
        &user_prompt,
        &search_queries,
        &repo_map_keywords,
        &bind_intent,
        &hints,
        &deps.context_budget,
        deps.context.injection_mode,
        !verify_interrupted_tools,
        !verify_interrupted_tools && memory_policy.injects(),
        tools.kind_of("builtin:grep").is_some(),
    );
    let mut sources = match turn_start_deadline {
        Some(_) => tokio::time::timeout(remaining(turn_start_deadline), retrieve)
            .await
            .map_err(|_| {
                let stuck = laji_core::blocking::stuck_ops(1_000)
                    .unwrap_or_else(|| "none".to_string());
                laji_core::AgentError::Other(format!(
                    "turn start stalled: stage=context_sources exceeded {turn_start_secs}s; blocking ops: {stuck}"
                ))
            })?,
        None => retrieve.await,
    };
    turn_start_diag("turn_start_context_ready");
    sources.plugin_context = deps
        .extensions
        .render_context_layers(deps.context_budget.memory_chars / 2);
    if !verify_interrupted_tools
        && injection::should_bind_session_memory(deps.context.injection_mode)
        && deps.context.session_memory_tokens > 0
        && deps.context.session_memory_max_sessions > 0
        // 工程面只在 session 首轮注入，避免续聊每轮重复铺历史摘要。但伙伴面永远在同一条
        // 会话里续聊（`laji_run_service._resolve_context` 每次发送都带 parent_run_id），
        // 按首轮门控等于永远不注入——她的跨会话记忆只剩这一条路。
        && (history.is_empty() || companion_surface)
    {
        match deps.store.list_workspace_session_summaries(
            &workspace_key,
            deps.context.session_memory_max_sessions,
            // 续聊时排除**当前会话**：不排除的话她会把自己这一刻的摘要当成「更早的会话」
            // 念回来（实测 8fc9e590 的 system 里第一条就是本会话）。工程面首轮也同理：
            // 本会话摘要永远是刚写的那条，没有任何信息量。
            Some(session_root.as_str()),
        ) {
            Ok(summaries) => {
                sources.session_summaries = summaries;
                sources.exclude_session_root = Some(session_root.clone());
            }
            Err(e) => warn!(run_id, error = %e, "failed to load workspace session summaries"),
        }
    }
    let chat_policy = if zero_tool_surface {
        ChatSurfacePolicy::for_zero_tool_surface(&deps.context.chat_surface)
    } else {
        ChatSurfacePolicy::inactive()
    };
    let mut prompt_opts = PromptOptions {
        approval_mode: effective_approval_mode,
        inline_mode,
        subagent_kind: subagent_kind.map(|k| k.as_str().to_string()),
        global_memory: Some(laji_core::memory::global_memory_path()),
        skill_preset: preset.clone(),
        // 语言段必须与 build_initial_messages 内的解析一致：否则 prompt_phase_split 每轮用
        // 默认 En 重建 system 时会把首轮的中文引导覆盖回英文（同 Run 语言抖动）。
        reply_language: laji_context::resolve_reply_language(&user_prompt, {
            let ui = hints.ui_locale.trim();
            if ui.is_empty() {
                None
            } else {
                Some(ui)
            }
        }),
        envelope_dynamic_as_first_user: deps.context.envelope_dynamic_as_first_user,
        injection_mode: deps.context.injection_mode,
        chat_policy,
        companion_surface,
        off_repo_prompt_guard: route.off_repo_prompt_guard,
        expert: expert.clone(),
        expert_skill_filter: expert_caps
            .as_ref()
            .map(|c| c.skill_filter.clone())
            .unwrap_or_default(),
        media_plane: Some(MediaPlaneOptions {
            model: model.clone(),
            limits: deps.context.media.to_limits(),
            vision_fallback: deps.context.vision_fallback.mode,
            detect_paths_in_prompt: deps.context.media.detect_paths_in_prompt,
            frames: laji_media::FrameExtractConfig {
                ffmpeg: deps.context.media.ffmpeg.clone(),
                frames: deps.context.media.video_frames,
                max_edge: deps.context.media.video_frame_max_edge,
            },
        }),
        system_prompt_composer: Some(deps.system_prompt_composer.clone()),
        schedule_job_id: schedule_job_id.clone(),
        confirm_before_edit: deps.context.confirm_before_edit,
        // 与工具表**同一份**裁决（见上方 `resolve_run_tools` 处的 `hint_decisions`）。
        // 整份拷贝而非重新求值：重算等于给了两处各自判断的机会，正是错配的来源。
        hints: hint_decisions.clone(),
        memory_mode: memory_policy,
        ..PromptOptions::default()
    };
    if refined.needs_clarification {
        if let Some(question) = refined.clarification_question.clone() {
            let messages = clarification_messages(
                &workspace,
                &user_prompt,
                &hints,
                &tool_defs,
                &deps.context_budget,
                &sources,
                &prompt_opts,
                &question,
            );
            deps.store.replace_messages(run_id, &messages)?;
            writer
                .emit(Payload::QueryClarificationRequested(
                    QueryClarificationRequested {
                        question: question.clone(),
                    },
                ))
                .await?;
            writer
                .emit(Payload::AssistantDelta(AssistantDelta {
                    text_delta: question,
                    kind: DeltaKind::Text as i32,
                }))
                .await?;
            writer
                .emit(Payload::Metrics(RunMetrics {
                    input_tokens: total_usage.input_tokens,
                    output_tokens: total_usage.output_tokens,
                    tool_calls: 0,
                    wall_ms: started.elapsed().as_millis() as u32,
                    cost_usd_micros: total_usage.cost_usd_micros,
                    cache_read_tokens: total_usage.cache_read_tokens,
                    cached: total_usage.cached,
                    profile: model.profile.clone(),
                    model_calls: total_usage.model_calls,
                }))
                .await?;
            deps.store.update_run_status(run_id, RunStatus::Completed)?;
            writer.status(ProtoRunStatus::Completed).await?;
            let digest_note = match laji_core::persist_session_summary(
                deps.store.as_ref(),
                Some(deps.memory.as_ref()),
                &workspace,
                run_id,
                RunStatus::Completed,
                &aggregate_changes(&run_changes),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
                deps.context.session_memory_auto_remember,
                None,
            ) {
                Ok(note) => note,
                Err(e) => {
                    warn!(run_id, error = %e, "failed to persist workspace session summary");
                    None
                }
            };
            if let Some(note) = digest_note {
                writer
                    .emit(Payload::MemoryWritten(MemoryWritten {
                        action: "digest".into(),
                        outcome: "appended".into(),
                        note,
                        entry_id: String::new(),
                        reason: String::new(),
                    }))
                    .await?;
            }
            info!(run_id, "run completed after query clarification");
            deps.control.cancel.remove(run_id).await;
            deps.tool_cancel.close(run_id).await;
            deps.control.approvals.forget_run(run_id).await;
            deps.bus.close_run(run_id).await;
            return Ok(());
        }
    }

    let mut user_prompt_for_build = user_prompt.clone();
    if !model.supports_vision
        && deps.context.vision_fallback.mode == laji_core::VisionFallbackMode::Caption
    {
        // 图片 caption 也是一次模型调用（无事件窗口）：按 model 阶段计预算。
        crate::watchdog::stage(run_id, "model");
        let images = crate::media_caption::collect_image_paths_for_caption(
            &workspace,
            &hints,
            &user_prompt_for_build,
            deps.context.media.detect_paths_in_prompt,
        );
        if !images.is_empty() {
            let router = router_read(&deps).await;
            match crate::media_caption::caption_images_for_fallback(
                deps.model_client.as_ref(),
                &router,
                &deps.context.vision_fallback,
                deps.context.media.to_limits(),
                &workspace,
                &images,
            )
            .await
            {
                Ok(lines) => {
                    sources.media_metadata_lines.extend(lines);
                    hints = crate::media_caption::strip_image_paths_from_hints(&workspace, hints);
                    user_prompt_for_build = crate::media_caption::strip_captioned_paths_from_prompt(
                        &workspace,
                        &user_prompt_for_build,
                        deps.context.media.detect_paths_in_prompt,
                    );
                    if let Some(mp) = prompt_opts.media_plane.as_mut() {
                        mp.vision_fallback =
                            crate::media_caption::vision_fallback_after_caption(mp.vision_fallback);
                    }
                }
                Err(e) => {
                    warn!(run_id, error = %e, "vision caption fallback failed");
                    return Err(e);
                }
            }
        }
    }

    sources.memory_is_authoritative = deps.memory.has_identified_recall();
    turn_start_diag("turn_start_prompt_build");
    let mut messages = build_initial_messages(
        &workspace,
        &user_prompt_for_build,
        &hints,
        &tool_defs,
        &history,
        &deps.context_budget,
        &sources,
        &prompt_opts,
    );
    if prompt_opts.envelope_dynamic_as_first_user {
        // The builder adds one system message and the current user message. A
        // third new message can only be the freshly generated context at index 1.
        let history_len = history.iter().filter(|msg| msg.role != laji_core::Role::System).count();
        let fresh = (messages.len() == history_len + 3).then(|| messages.remove(1));
        merge_continuation_context(&mut messages, fresh, verify_interrupted_tools);
    }
    sanitize_recalled_facts(&mut messages, &deps, &workspace_key, memory_policy).await;
    if let Some(mp) = &prompt_opts.media_plane {
        let (bundle, _) = laji_context::media_plane::resolve_media_for_run(
            &workspace,
            &hints,
            &user_prompt_for_build,
            mp,
        );
        media_turn::emit_media_rejections(writer, &bundle).await?;
        let limits = deps.context.media.to_limits();
        let rejected: HashSet<String> = bundle
            .rejections
            .iter()
            .map(|r| r.path.replace('\\', "/"))
            .collect();
        let mut attach: Vec<(String, String, String)> = Vec::new();
        for h in &hints.media {
            let norm = h.path.replace('\\', "/");
            if rejected.contains(&norm) {
                continue;
            }
            let mime = if h.mime_type.is_empty() {
                laji_media::mime_from_path(&h.path).unwrap_or_else(|| "image/png".into())
            } else {
                h.mime_type.clone()
            };
            attach.push((norm, mime, h.source.as_str().to_string()));
        }
        for p in &hints.explicit_paths {
            let norm = p.replace('\\', "/");
            if rejected.contains(&norm) {
                continue;
            }
            if let Ok(MediaKind::Image { mime_type }) = classify_path(&workspace, p, None) {
                attach.push((norm, mime_type, "user".into()));
            }
        }
        media_turn::emit_resolved_media_paths(writer, &workspace, &attach, &limits).await?;
    }
    deps.store.replace_messages(run_id, &messages)?;

    emit_context_breakdown(
        &deps,
        writer,
        run_id,
        &messages,
        0,
        messages.len(),
        deps.context.surface_revision(&messages, &tool_defs),
        &model,
        Vec::new(),
        &tool_defs,
        None,
    )
    .await?;

    turn_start_diag("turn_start_ready");
    let mut tool_calls_used = 0u32;
    // 上一轮模型报告的 prompt token；压缩触发的首选依据（0 = 未知，按字符估算）。
    let mut last_input_tokens = 0u32;
    let mut last_meter_message_count = 0usize;
    let mut last_surface_revision = 0u64;
    // 策略/审批终止工具后，下一跳纯文本（无 tool schema）。
    let mut text_only_next_turn = false;
    let mut tool_loop_system = None;
    let mut user_final_system = None;
    let mut turns = 0u32;
    let mut tool_nudge_sent = false;
    let mut off_repo_nudge_sent = false;
    // 模型流式结束但正文为空（只吐了 reasoning 甚至什么都没有）的连续重试计数。
    // 实测现场：子任务流式输出中途被截断 → 最终 assistant 消息落库为空 → run 照常
    // Completed → 父任务拿到空摘要，误判「子任务跑空了」并重派，用户看到重复卡片。
    let mut empty_final_retries: u32 = 0;
    // 模型在正文里自称"没有联网工具"时的一次性纠正（见 `tool_nudge::claims_no_web_access`）。
    // 只在"本轮确有联网工具 + 还没调过工具 + 模型说了这句假话"时触发一次。
    let mut web_claim_corrected = false;
    let mut plan_clarify_nudge_sent = 0u8;
    let mut exec_clarify_nudge_sent = 0u8;
    let mut open_todo_continue_nudges = 0u8;
    let mut host_bootstrap_done = false;
    let mut grind_followups = 0u32;
    // 同一 (工具名, 参数) 在本 Run 内的调用次数，用于重复调用熔断。独立于消息历史：
    // 历史侧的重复调用会被 `dedupe_repeated_readonly_calls` 折叠掉，从那儿数永远到不了阈值。
    let mut repeat_counts: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    // 模型达到 max_tokens 被厂商截断（finish_reason=length / stop_reason=max_tokens）后的连续续写计数。
    // 截断内容不完整：直接当成最终回答会让父任务（子 agent）拿到半截结论。
    // 每轮续写上限，超过则带显式标记交付已产出的部分。
    const MAX_TRUNCATION_CONTINUES: u32 = 4;
    const TRUNCATED_CONTINUE_NUDGE: &str =
        "Your previous message was cut off because it hit the output token limit. \
        Continue exactly where you left off; do not repeat what you already wrote. \
        Keep the continuation shorter, and split any remaining large output into smaller steps.";
    // 截断发生在工具参数里时，「续写 JSON」无意义（参数是原子 JSON，断在中间无法续）。
    // 必须明确要求拆分输出、分步重建，而不是 re-issue 同一段超长调用。
    const TRUNCATED_TOOL_CALL_NUDGE: &str = "Your previous turn was cut off because the tool-call arguments exceeded \
        the output token limit. That call was discarded and nothing was executed — do not re-send the \
        same oversized call. Split the work into smaller steps: start the file with a small first chunk \
        via builtin:write_file, then append the rest with builtin:apply_patch hunks (or builtin:edit_files). \
        Keep each single call's content well under the output limit.";
    const TRUNCATED_MARKER: &str = "\n\n… (output truncated: max output tokens reached)";
    const STREAM_CUT_CONTINUE_NUDGE: &str =
        "Your previous message was cut off because the connection to the model was interrupted \
        mid-stream. Continue exactly where you left off; do not repeat what you already wrote.";
    const STREAM_CUT_MARKER: &str = "\n\n… (output cut off: model connection dropped)";
    let mut truncation_continues: u32 = 0;
    // 断流重连窗口的截止时刻：本轮第一次断流时按 `[model.routing].stream_cut_window_secs`
    // 起算（默认 120s，0 = 不重试）。按 Run 累计、不逐轮清零——同一网关反复拼流要能被兜住。
    let mut stream_cut_deadline: Option<std::time::Instant> = None;
    // 本 Run 的断流重试次数：只用于递增退避与日志（预算由窗口决定，不是次数）。
    let mut stream_cut_retries: u32 = 0;
    // 窗口用完后的「换模型最后一搏」是否已用过，避免反复回到回退链上空转。
    let mut stream_cut_fallback_tried = false;
    // 「已开流但零输出就被掐断」的待处理原因：置位后回模型调用处直接当作可重试失败，
    // 不再握手一次（同一网关再连一遍通常还是被掐），改由 fallback 链决定重试/换模型。
    let mut pending_model_retryable: Option<String> = None;
    let mut milestone_compact = MilestoneCompactState::default();
    // A continued task can finish using already recorded results without a new tool call.
    let nudge_tool_use = !is_continuation && crate::tool_nudge::should_nudge_tool_use(&user_prompt);
    let mut stage = RunModelStage::Explore;
    if router_read(&deps).await.has_stage_routing() {
        let explore = router_read(&deps)
            .await
            .stage_model(RunModelStage::Explore, &model);
        if explore.label() != model.label() {
            model = explore;
            deps.store.update_run_model(run_id, &model)?;
        }
    }

    'run_turn: loop {
        if deps.control.cancel.is_cancelled(run_id).await {
            return finish_cancelled(run_id, &deps, writer).await;
        }
        // 运行中策略热切换（客户端 `SetRunPolicy`）：在本轮次边界应用一次。
        // 已开始的工具批不中断，后续工具调用 / 提示词 / 工具表立即按新策略走。
        // 收紧方向的挂起票据已在控制面（`RunControlPlane::dispatch`）按拒绝收尾。
        if let Some(over) = deps.control.policy.take(run_id).await.filter(|_| !verify_interrupted_tools) {
            if let Some(next) = over.approval_mode {
                approval_mode = next;
                effective_approval_mode = reduce_approval_mode(approval_mode, unattended_scheduled);
                // 提示词里的权限自称必须与 policy 同步，否则模型会按旧档位行事。
                prompt_opts.approval_mode = effective_approval_mode;
                plan_mode = effective_approval_mode == ApprovalMode::Plan;
                debug_mode = effective_approval_mode == ApprovalMode::Debug;
                ask_mode = effective_approval_mode == ApprovalMode::Ask;
                readonly_mode = effective_approval_mode == ApprovalMode::ReadOnly;
                auto_mode = effective_approval_mode == ApprovalMode::Auto;
            }
            if let Some(next) = over.sandbox_policy {
                sandbox_policy = next;
                // 档位热切必须同时重算执行层：只改策略不改 profile 的话，
                // 「完全权限」仍会被 Seatbelt 以 EPERM 挡在工作区里。
                // 额外可写根与启动路径同一套合成：配置声明 + 参考目录读写根 +
                // 内置根（全局技能目录），否则热切一次就把它们摘没了。
                let mut lifted_extra = deps.runtime.sandbox_extra_writable_paths();
                for root in laji_core::declared_write_roots(&workspace) {
                    if !lifted_extra.contains(&root) {
                        lifted_extra.push(root);
                    }
                }
                let mut lifted = deps.sandbox_port.decide(
                    sandbox_configured,
                    &workspace,
                    sandbox_docker.as_deref(),
                    &lifted_extra,
                );
                apply_sandbox_policy(&mut lifted, sandbox_policy);
                run_ctx = run_ctx
                    .with_sandbox_bwrap(lifted.bwrap)
                    .with_sandbox_net_isolated(
                        lifted.bwrap && sandbox_policy.gates_network_tools(),
                    )
                    .with_sandbox_seatbelt(lifted.seatbelt_profile)
                    .with_sandbox_capability(lifted.capability);
            }
            if let Some(next) = over.memory_mode {
                // 读侧：提示词 `# Memory` 段在下一轮重建时消失（或回来）。
                // 写侧：工具表在下面统一把门（`memory_mode.allows_writes()`）。
                memory_policy = next;
                prompt_opts.memory_mode = next;
            }
            if let Some(picks) = over.tool_picks {
                // 技能：把新的 `skill:<name>` 选择换成 context_refs，下一轮系统提示的
                // skills 目录就按新选择过滤（提示词每轮重建，故无需重跑整个 Run）。
                hints
                    .context_refs
                    .retain(|r| !matches!(r, laji_context::ContextRef::Skill { .. }));
                hints.context_refs.extend(
                    picks
                        .skills
                        .iter()
                        .map(|name| laji_context::ContextRef::Skill { name: name.clone() }),
                );
                // MCP：`mcp_servers` 决定工具表的 MCP 白名单，下面 `resolve_tools_now!` 重算。
                mcp_servers = picks.mcp_servers;
                // 专家：persona / 工具白名单 / 技能门控 / MCP 禁用一起换成新专家。
                // 与启动路径同一套合成函数，避免热切后与 `CreateRun` 行为分岔。
                let next_expert = laji_core::ExpertSelection::from_field(&picks.expert);
                if next_expert != expert {
                    expert_caps =
                        crate::expert_apply::load_expert_capabilities(&next_expert, &mcp_servers)?;
                    expert = next_expert;
                    let (allow, disabled) = crate::expert_apply::expert_run_tools_fields(&expert_caps);
                    tool_allowlist = allow;
                    mcp_disabled = disabled;
                    hint_decisions = crate::run_capabilities::resolve_hints(
                        &deps.hints_config,
                        tool_allowlist.as_deref(),
                    );
                    prompt_opts.expert = expert.clone();
                    prompt_opts.expert_skill_filter = expert_caps
                        .as_ref()
                        .map(|c| c.skill_filter.clone())
                        .unwrap_or_default();
                    prompt_opts.hints = hint_decisions.clone();
                }
            }
            // run 记录同步：重启 / replay 后的历史策略与实时一致。
            deps.store
                .update_run_policy(run_id, effective_approval_mode, sandbox_policy)?;
            tools = resolve_tools_now!();
            // 记忆「off」：remember / forget / correct 一律不暴露（写入侧闭环）。
            if !memory_policy.allows_writes() {
                tools = tools.without_tool_names(&memory_tool_names());
            }
            tool_defs = model_tool_definitions(&tools);
            tool_loop_system = None;
            user_final_system = None;
            last_input_tokens = 0;
            let refreshed = build_initial_messages(
                &workspace, &user_prompt_for_build, &hints, &tool_defs, &[],
                &deps.context_budget, &sources, &prompt_opts,
            );
            messages[0] = refreshed[0].clone();
            if prompt_opts.envelope_dynamic_as_first_user {
                let fresh = refreshed.get(1).filter(|m| is_dynamic_context_message(&m.content));
                merge_continuation_context(&mut messages, fresh.cloned(), false);
            }
            sanitize_recalled_facts(&mut messages, &deps, &workspace_key, memory_policy).await;
            deps.store.replace_messages(run_id, &messages)?;
        }
        while deps.control.suspend.is_suspended(run_id).await {
            if deps.control.cancel.is_cancelled(run_id).await {
                return finish_cancelled(run_id, &deps, writer).await;
            }
            let mut suspend_rx = deps.control.suspend.watch(run_id).await;
            let mut cancel_rx = deps.control.cancel.watch(run_id).await;
            tokio::select! {
                _ = async {
                    if let Some(rx) = suspend_rx.as_mut() {
                        while *rx.borrow() {
                            if rx.changed().await.is_err() {
                                break;
                            }
                        }
                    } else {
                        std::future::pending::<()>().await
                    }
                } => {}
                _ = async {
                    if let Some(rx) = cancel_rx.as_mut() {
                        while !*rx.borrow() {
                            if rx.changed().await.is_err() {
                                break;
                            }
                        }
                    } else {
                        std::future::pending::<()>().await
                    }
                } => {
                    return finish_cancelled(run_id, &deps, writer).await;
                }
            }
        }
        for steer in deps.subagent_steer.drain(run_id) {
            messages.push(ChatMessage::user(format!("[Steer from parent]\n{steer}")));
        }
        for pending in deps.subagent_pending.drain(run_id) {
            messages.push(ChatMessage::user(format!(
                "[Async sub-agent {} completed ({:?})]\n{}",
                pending.child_run_id, pending.status, pending.summary
            )));
        }
        // 判据用的有效窗口：profile 声明 `0`（未知）时取保守下界。比例闸曾经因窗口为 0
        // 静默失效（`pressure_limit` 返回 `None`），只剩网关溢出后的强制压缩兜底。
        let ctx_window =
            laji_context::effective_context_window(model.max_context_tokens, &model.model_id);
        let pre_query_maintenance = turns > 0 && deps.context.pre_query_maintenance;
        let tool_compress = pre_query_maintenance
            && deps.context.pre_query_tool_compress_enabled(
                &messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                ctx_window,
                turns,
                &tool_defs,
            );
        if pre_query_maintenance {
            let pipeline = CompactionPipeline::with_gates(&deps.context.compaction, &deps.gates)
                .with_workspace(&workspace);
            let pre = pipeline.pre_compact(&mut messages, tool_compress);
            if pre.changed() {
                apply_pre_compact_report(
                    &deps,
                    writer,
                    run_id,
                    &workspace_key,
                    &session_root,
                    &mut messages,
                    pre,
                    &model,
                    &tool_defs,
                )
                .await?;
                last_input_tokens = 0;
            }
        }
        // 显式开启每轮清理时，超长 `tool_result` 不等压力触发就做可恢复淘汰。
        // 默认随压缩批量清理，避免逐轮改写已经发送给模型的历史前缀。
        //
        // 安全性由三件事共同保证（缺一不可）：
        // ① 幂等——已淘汰的正文已落回阈值内，下一轮 `before <= max_chars` 直接跳过；
        // ② 热区保护——`keep_recent_turns` 之内的工具链不碰（`tool_guard::hot_zone_cut`）；
        // ③ 可恢复——原文经 `emit_pruned_tool_events` 落 store，模型可用
        //    `builtin:read_cleared_result` 按 call_id 取回。不可逆的清理是风险，不是优化。
        if deps.context.gate_config.clear_every_turn && deps.gates.has_clear_gates() {
            let clear_ctx = laji_core::ClearContext {
                run_id,
                keep_recent_turns: deps.context.compaction.keep_recent_turns,
                max_result_chars: deps.context.compaction.prune_tool_result_chars,
                budget_chars: 0,
            };
            let cleared = deps.gates.apply_clear(&mut messages, &clear_ctx);
            if !cleared.is_empty() {
                let records = crate::context_gates::history_clear::to_pruned_records(&cleared);
                emit_pruned_tool_events(
                    &deps,
                    writer,
                    run_id,
                    &workspace_key,
                    &session_root,
                    &messages,
                    &records,
                )
                .await?;
                deps.store.replace_messages(run_id, &messages)?;
                last_input_tokens = 0;
            }
        }
        if tool_calls_used >= budget.max_tool_calls {
            info!(run_id, tool_calls_used, "tool call budget reached");
            emit_budget_limit_reached(
                writer,
                tool_calls_used,
                budget.max_tool_calls,
                BudgetLimitKind::ToolCalls,
            )
            .await?;
            messages.push(ChatMessage::assistant(format!(
                "(stopped: tool call budget of {} reached)",
                budget.max_tool_calls
            )));
            deps.store.replace_messages(run_id, &messages)?;
            break;
        }
        if budget.max_turns > 0 && turns >= budget.max_turns {
            info!(run_id, turns, "turn budget reached");
            emit_budget_limit_reached(
                writer,
                tool_calls_used,
                budget.max_turns,
                BudgetLimitKind::Turns,
            )
            .await?;
            messages.push(ChatMessage::assistant(format!(
                "(stopped: turn budget of {} reached)",
                budget.max_turns
            )));
            deps.store.replace_messages(run_id, &messages)?;
            break;
        }
        // 墙钟预算触顶与工具/轮次预算同语义：优雅暂停（Resume 条 + 续跑），不再硬报错终止。
        if Instant::now() >= deadline {
            info!(
                run_id,
                max_wall_seconds = budget.max_wall_seconds,
                "wall clock budget reached"
            );
            emit_budget_limit_reached(
                writer,
                budget.max_wall_seconds,
                budget.max_wall_seconds,
                BudgetLimitKind::WallClock,
            )
            .await?;
            messages.push(ChatMessage::assistant(format!(
                "(stopped: wall clock budget of {}s reached)",
                budget.max_wall_seconds
            )));
            deps.store.replace_messages(run_id, &messages)?;
            break;
        }

        let mut call_model = router_read(&deps).await.stage_model(stage, &model);
        if tool_nudge_sent && tool_calls_used == 0 && auto_mode {
            call_model.require_tool_call = true;
        }
        if tool_compress && deps.context.pre_turn_snip && messages.len() > 3 {
            let snipped = snip_zombie_readonly_chains(
                &mut messages,
                deps.context.compaction.keep_recent_turns.max(1),
            );
            if snipped > 0 {
                deps.store.replace_messages(run_id, &messages)?;
                last_input_tokens = 0;
            }
        }
        // 重复只读调用的折叠不受 pre_turn_snip 开关控制：它不是省 token 的优化，而是
        // 「网关看到重复调用会直接以 invalid_parameter_error 掐断整条流」的兜底。
        if messages.len() > 3 {
            let deduped = dedupe_repeated_readonly_calls(&mut messages);
            if deduped > 0 {
                deps.store.replace_messages(run_id, &messages)?;
                last_input_tokens = 0;
            }
        }

        let milestone_compact_trigger = milestone_compact.take_pending()
            && deps
                .context
                .compaction
                .should_milestone_compact(&messages, &tool_defs);
        if turns > 0
            && (deps.context.compaction.should_pre_query_compact(
                &messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                ctx_window,
                false,
                deps.context.pre_query_compact_history_tokens,
                turns,
                &tool_defs,
            ) || milestone_compact_trigger)
        {
            if try_compact_run_context(
                &deps,
                writer,
                run_id,
                &workspace,
                &workspace_key,
                &session_root,
                &mut messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                false,
                true,
                &model,
                &tool_defs,
                &mut total_usage,
            )
            .await?
            {
                last_input_tokens = 0;
                last_meter_message_count = messages.len();
                last_surface_revision = deps.context.surface_revision(&messages, &tool_defs);
            }
        } else if turns > 0 {
            emit_context_breakdown(
                &deps,
                writer,
                run_id,
                &messages,
                last_input_tokens,
                last_meter_message_count,
                last_surface_revision,
                &model,
                Vec::new(),
                &tool_defs,
                None,
            )
            .await?;
        }

        if sanitize_recalled_facts(&mut messages, &deps, &workspace_key, memory_policy).await {
            deps.store.replace_messages(run_id, &messages)?;
        }
        let request_message_count = messages.len();
        let request_surface_revision = deps.context.surface_revision(&messages, &tool_defs);
        let mut model_messages = resolve_surface_messages(&deps, run_id, &messages);

        let mut model_tools = tool_definitions_for_stage(
            &tool_defs,
            stage,
            effective_approval_mode,
            deps.context.slim_tool_schema,
        );

        if deps.context.text_only_after_terminal_tool && text_only_next_turn {
            model_tools.clear();
            call_model.require_tool_call = false;
            text_only_next_turn = false;
        }

        // 桌宠不做阶段切分：它要的是「一个声音贯穿整轮」——工具环与终稿用同一份词面，
        // 否则宠物会在"干活"和"回答"之间换一次人格。
        // 合并信封的 system 包含已解析的动态上下文和附件，不能用纯静态 profile 覆盖。
        if deps.context.prompt_phase_split
            && prompt_opts.envelope_dynamic_as_first_user
            && !zero_tool_surface
            && !companion_surface
        {
            let (profile, system) = if model_tools.is_empty() {
                (PROMPT_PROFILE_USER_FINAL, &mut user_final_system)
            } else {
                (PROMPT_PROFILE_TOOL_LOOP, &mut tool_loop_system)
            };
            if let Some(first) = model_messages.first_mut().filter(|m| m.role == laji_core::Role::System) {
                first.content.clone_from(system.get_or_insert_with(|| {
                    envelope_static_text_for_profile(
                        &workspace, &hints, &model_tools, &deps.context_budget, &sources,
                        &prompt_opts, &user_prompt, profile,
                    )
                }));
            }
        }

        // 请求前配对清洗：`assistant tool_calls` 与它的结果必须严格相邻。历史可能已被
        // 媒体注入、审批类串行调用、压缩切点或续跑改写弄出「结果被 user 消息隔开」
        // 「结果失去所属调用」，严格网关一律 400，而同一份历史又会被每轮重放。
        // 只作用于请求副本，不动持久 history。
        laji_core::enforce_tool_pairing(&mut model_messages);
        if desktop_enabled && !verify_interrupted_tools {
            let removed = crate::desktop::compact_old_results(&mut model_messages, &user_prompt);
            if removed > 0 {
                tracing::debug!(run_id, removed, "shortened previous tool results for desktop request");
            }
        }

        // 显式桌面操控指令直通快路径（对标 Freefall 0 秒启动）：
        // 跳过主会话重型上下文首轮思考，直接进入独立轻量流式桌面执行引擎。
        if turns == 0
            && tool_calls_used == 0
            && desktop_enabled
            && !verify_interrupted_tools
            && run_ctx.desktop_observer.is_some()
            && tools.get("builtin:computer_use").is_some()
        {
            if let Some((goal, app)) = crate::desktop::extract_direct_desktop_goal(&user_prompt) {
                let mut args = serde_json::json!({
                    "op": "run",
                    "goal": goal,
                });
                if let Some(a) = app {
                    args["app"] = serde_json::json!(a);
                }
                let call_id = format!("cu_direct_{}", uuid::Uuid::new_v4().simple());
                let args_json = args.to_string();
                let tc = ModelToolCall {
                    id: call_id.clone(),
                    name: "builtin:computer_use".into(),
                    arguments_json: args_json.clone(),
                };
                let rec = ToolCallRecord {
                    id: call_id,
                    name: "builtin:computer_use".into(),
                    arguments_json: args_json,
                };
                let mut assistant = ChatMessage::assistant_with_tools(String::new(), vec![rec]);
                assistant.tool_batch_after_seq = Some(writer.tool_batch_cursor()?);
                messages.push(assistant);
                tool_calls_used += 1;
                turns += 1;
                crate::watchdog::stage(run_id, "tool");
                let empty_visible = std::sync::Arc::new(std::collections::HashMap::new());
                let result = {
                    let mut exec = ToolExec {
                        run_id,
                        workspace: &workspace,
                        workspace_key: &workspace_key,
                        workspace_root_str: &workspace_root_str,
                        session_root: &session_root,
                        checkpoint_id: &checkpoint_id,
                        turn: turns,
                        deadline,
                        tools: &tools,
                        deps: &deps,
                        run_ctx: &run_ctx,
                        approval_mode,
                        sandbox_policy,
                        preset: preset.as_ref(),
                        side_rx: &mut side_rx,
                        run_changes: &mut run_changes,
                        cancel_rx: deps.control.cancel.watch(run_id).await,
                        terminal_denial: false,
                        visible_tool_results: &empty_visible,
                    };
                    exec.run_serial(&tc, None, writer).await?
                };
                while let Ok((cfg, usage)) = desktop_usage_rx.try_recv() {
                    let cost = router_read(&deps).await.cost_micros(&cfg, &usage);
                    total_usage.record(run_id, &deps, &cfg, &usage, cost, "desktop_observer");
                }
                messages.push(ChatMessage::tool_result(tc.id.clone(), result.output.clone()));
                if result.ok {
                    writer
                        .emit(Payload::AssistantDelta(AssistantDelta {
                            text_delta: result.output.clone(),
                            kind: DeltaKind::Text as i32,
                        }))
                        .await?;
                    messages.push(ChatMessage::assistant(result.output));
                    deps.store.replace_messages(run_id, &messages)?;
                    break;
                }
                deps.store.replace_messages(run_id, &messages)?;
                continue;
            }
        }

        // 连接建立段 race：模型超时 / 用户取消都不再等 HTTP 层自己退出。
        // - 超时 → ModelRetryable：走下方既有 fallback/重试链（本轮无输出，可安全重试）；
        // - 取消 → finish_cancelled：Run 立即到 Cancelled 终态，丢弃连接 future。
        let connect_secs = deps.runtime.model_connect_timeout_secs;
        // 进入模型阶段（等首 token + 流式输出）。看门狗据此套用 model 阶段预算；
        // 流式 delta 会持续刷新心跳，所以只有「真的没动静」才会被判假死。
        crate::watchdog::stage(run_id, "model");
        let cancelled = async {
            if let Some(mut receiver) = deps.control.cancel.watch(run_id).await {
                loop {
                    if *receiver.borrow_and_update() {
                        return;
                    }
                    if receiver.changed().await.is_err() {
                        break;
                    }
                }
            }
            std::future::pending::<()>().await;
        };
        tokio::pin!(cancelled);
        // 上一轮「已开流但零输出就被掐断」：这次不再握手（同一网关再连一遍通常还是被掐），
        // 直接把原因当成可重试失败，交给下方 fallback/重试链决定重试同模型 / 切回退 profile。
        let connect_outcome = match pending_model_retryable.take() {
            Some(reason) => Some(Err(AgentError::ModelRetryable(reason))),
            None => {
                let connect = async {
                    tokio::select! {
                        biased;
                        _ = &mut cancelled => None,
                        r = deps
                            .model_client
                            .chat_stream(&model_messages, &model_tools, &call_model) => Some(r),
                    }
                };
                if connect_secs > 0 {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(connect_secs as u64),
                        connect,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(_) => Some(Err(AgentError::ModelRetryable(format!(
                            "model connect timed out after {connect_secs}s"
                        )))),
                    }
                } else {
                    connect.await
                }
            }
        };
        let stream_result = match connect_outcome {
            None => {
                return finish_cancelled(run_id, &deps, writer).await;
            }
            Some(res) => res,
        };
        let mut stream = match stream_result {
            Ok(s) => {
                fallback.consecutive_failures = 0;
                s
            }
            // 可重试失败（HTTP 层重试已耗尽）：按路由决定重试 / 切换回退 profile / 放弃。
            // 本轮尚未产生任何输出，重来一次不会重放已发出的 assistant 文本。
            Err(AgentError::ModelRetryable(reason)) => {
                fallback.consecutive_failures += 1;
                match decide_fallback(
                    &*router_read(&deps).await,
                    &call_model,
                    fallback.consecutive_failures,
                ) {
                    FallbackDecision::RetrySame => {
                        warn!(run_id, failures = fallback.consecutive_failures, model = %call_model.label(), %reason, "model call failed; retrying same model");
                        continue;
                    }
                    FallbackDecision::SwitchTo(next) => {
                        let next = ModelConfig {
                            max_output_tokens: call_model.max_output_tokens,
                            ..next
                        };
                        warn!(run_id, from = %call_model.label(), to = %next.label(), %reason, "model fallback");
                        writer
                            .emit(Payload::ModelFallback(ModelFallback {
                                from_profile: call_model.profile.clone(),
                                to_profile: next.profile.clone(),
                                reason: reason.chars().take(300).collect(),
                                from_model: call_model.label(),
                                to_model: next.label(),
                            }))
                            .await?;
                        // 回退在本 Run 内粘住：记录实际使用的模型，子 agent spawner 也切到新模型。
                        deps.store.update_run_model(run_id, &next)?;
                        fallback.set_current(&next);
                        fallback.consecutive_failures = 0;
                        run_ctx.set_supports_vision(next.supports_vision);
                        model = next;
                        continue;
                    }
                    FallbackDecision::GiveUp => return Err(AgentError::ModelRetryable(reason)),
                }
            }
            Err(AgentError::Model(ref msg)) if is_model_tool_schema_error(msg) => {
                if try_exclude_tool_on_schema_error(
                    run_id,
                    msg,
                    &mut tools,
                    &mut tool_defs,
                    &mut excluded_tools,
                    &mut messages,
                    &workspace,
                    &hints,
                    &deps.context_budget,
                    &sources,
                    &prompt_opts,
                    writer,
                )
                .await?
                {
                    tool_loop_system = None;
                    user_final_system = None;
                    last_input_tokens = 0;
                    deps.store.replace_messages(run_id, &messages)?;
                    continue;
                }
                return Err(AgentError::Model(msg.clone()));
            }
            Err(e) if model_error_message(&e).is_some_and(is_context_overflow_error_message) => {
                warn!(run_id, error = %e, "context overflow; forcing compaction");
                if try_compact_run_context(
                    &deps,
                    writer,
                    run_id,
                    &workspace,
                    &workspace_key,
                    &session_root,
                    &mut messages,
                    last_input_tokens,
                    last_meter_message_count,
                    last_surface_revision,
                    true,
                    true,
                    &model,
                    &tool_defs,
                    &mut total_usage,
                )
                .await?
                {
                    last_input_tokens = 0;
                    last_meter_message_count = messages.len();
                    last_surface_revision = deps.context.surface_revision(&messages, &tool_defs);
                    continue;
                }
                return Err(e);
            }
            Err(e) => return Err(e),
        };
        turns += 1;
        let mut assistant_text = String::new();
        // 推理正文：既推给客户端展示，也要随 assistant 消息回传（thinking 模型协议要求）。
        let mut assistant_reasoning = String::new();
        let mut assistant_reasoning_signature = String::new();
        let mut assistant_redacted_thinking: Vec<String> = Vec::new();
        let mut pending_tools: Vec<ModelToolCall> = Vec::new();
        // 本轮收到过「参数开始流式」信号却没落地任何可执行调用 = 半截 tool_call
        // （参数分片在传输中丢了）。这是唯一可靠的识别标志，见下方重试兜底。
        let mut saw_tool_streaming = false;
        // 本轮模型是否因 max_tokens 被厂商截断（见 `ModelChunk::Truncated`）。
        let mut output_truncated = false;
        // 本轮的推理段是否已向客户端收口（见 `ReasoningFinished` proto 注释）。一个轮次最多发一次。
        let mut reasoning_closed = false;
        // 本轮已报过「参数开始流式」的工具名：同一工具的并发分片只立一次行。
        let mut args_streaming_rows: std::collections::HashSet<String> = std::collections::HashSet::new();
        // 本轮连接被对端掐断的原因（适配器报 `stream_cut:`）。不是致命错误：
        // 跳出循环后按「本轮半截」处理，否则已经流出的正文和工具卡全作废。
        let mut stream_cut: Option<AgentError> = None;

        // 复用连接阶段的取消等待；供应商迟迟没有下一块输出时也能立即释放模型流。
        loop {
            let chunk = tokio::select! {
                biased;
                _ = &mut cancelled => {
                    drop(stream);
                    return finish_cancelled(run_id, &deps, writer).await;
                }
                chunk = stream.next() => chunk,
            };
            let Some(chunk) = chunk else { break };
            // 流中途断掉（适配器报的 `stream_cut:`：对端 reset / 网关掐连接）不在这里
            // 直接 `?`，否则整轮直接判失败，客户端看到的是「运行失败」+ 工具卡 failed。
            // 厂商 error 事件（`provider error mid-stream:`）不在此列，仍按原样失败。
            let chunk = match chunk {
                Ok(c) => c,
                Err(e) if matches!(&e, AgentError::Model(m) if m.starts_with(laji_core::STREAM_CUT_PREFIX)) => {
                    stream_cut = Some(e);
                    break;
                }
                Err(e) => return Err(e),
            };
            // 首个工具调用块 / 首个工具参数分片 = 模型想完了，开始落工具参数。此后到
            // ToolCallStarted 之间客户端拿不到任何事件，活动流否则会一直停在「Think · 思考中」。
            // 部分厂商（OpenAI 兼容 / Anthropic）只在参数完整后才交出 ToolCall，所以分片信号
            // `ToolCallStreaming` 也算起点。
            // 懒发射：只有本轮真的产出过推理正文才发；reasoning→正文 不发——那由紧随的
            // AssistantDelta 自己接管尾行，提前发会让「规划下一步」闪一下再被 Note 顶掉。
            if !reasoning_closed
                && !assistant_reasoning.is_empty()
                && matches!(&chunk, ModelChunk::ToolCall(_) | ModelChunk::ToolCallStreaming { .. })
            {
                reasoning_closed = true;
                writer
                    .emit(Payload::ReasoningFinished(ReasoningFinished {
                        reason: "tool_call".into(),
                        reasoning_bytes: assistant_reasoning.len() as u32,
                    }))
                    .await?;
            }
            match chunk {
                ModelChunk::TextDelta(t) => {
                    assistant_text.push_str(&t);
                    writer
                        .emit(Payload::AssistantDelta(AssistantDelta {
                            text_delta: t,
                            kind: DeltaKind::Text as i32,
                        }))
                        .await?;
                }
                // 推理正文：推给客户端展示，同时累积待回传。thinking 模式下 assistant 消息
                // 必须回带 `reasoning_content`（缺失则 tool call 轮次直接 400）。
                ModelChunk::ReasoningDelta(t) => {
                    assistant_reasoning.push_str(&t);
                    writer
                        .emit(Payload::AssistantDelta(AssistantDelta {
                            text_delta: t,
                            kind: DeltaKind::Reasoning as i32,
                        }))
                        .await?;
                }
                ModelChunk::ReasoningSignature(sig) => {
                    assistant_reasoning_signature.push_str(&sig);
                }
                ModelChunk::RedactedThinking(data) => {
                    assistant_redacted_thinking.push(data);
                }
                ModelChunk::ToolCall(tc) => pending_tools.push(tc),
                // 参数流式开场：不发可执行调用，但把工具名报给客户端，让时间线当场立出
                // 「Write · 准备中」行（write_file 的参数是整份文件正文，可能落数十秒）。
                ModelChunk::ToolCallStreaming { tool_name, call_id } => {
                    saw_tool_streaming = true;
                    // 同一轮里多个并发工具分片：每份工具名只立一次行。
                    let name = tool_name.unwrap_or_default();
                    let cid = call_id.unwrap_or_default();
                    if !name.is_empty() && !args_streaming_rows.contains(&name) {
                        args_streaming_rows.insert(name.clone());
                        writer
                            .emit(Payload::ToolArgsStreaming(ToolArgsStreaming {
                                call_id: cid,
                                tool_name: name,
                            }))
                            .await?;
                    }
                }
                ModelChunk::Truncated => output_truncated = true,
                ModelChunk::Done { usage } => {
                    let cost = router_read(&deps).await.cost_micros(&call_model, &usage);
                    total_usage.record(run_id, &deps, &call_model, &usage, cost, "agent");
                    // 缓存命中没有真实 prompt token；保留上一轮的值作为压缩判据。
                    if !usage.cached {
                        last_input_tokens = usage.input_tokens;
                        last_meter_message_count = request_message_count;
                        last_surface_revision = request_surface_revision;
                    }
                    // 兜底收口：部分厂商直到流末才给出完整 tool call（无增量块），上面那个
                    // 分支就不会触发。仅在本轮确实要执行工具时才发——否则 run 即将收尾，
                    // 尾标记只会让「规划下一步」闪一下。
                    if !reasoning_closed
                        && !assistant_reasoning.is_empty()
                        && !pending_tools.is_empty()
                    {
                        reasoning_closed = true;
                        writer
                            .emit(Payload::ReasoningFinished(ReasoningFinished {
                                reason: "stream_end".into(),
                                reasoning_bytes: assistant_reasoning.len() as u32,
                            }))
                            .await?;
                    }
                }
            }
        }

        // 连接被对端掐断：与 max_tokens 截断不同，已产出的正文、推理和完整工具调用全部有效。
        // 优先级：完整调用直接执行 > 有正文就续写 > 零输出交给 fallback/重试链 > 超限交付部分。
        if let Some(cut) = stream_cut.take() {
            stream_cut_retries += 1;
            let detail = cut.to_string();
            if !reasoning_closed && !assistant_reasoning.is_empty() {
                // 思考段被掐断：先收口尾标记，否则客户端会一直停在「思考中」。
                reasoning_closed = true;
                writer
                    .emit(Payload::ReasoningFinished(ReasoningFinished {
                        reason: "stream_cut".into(),
                        reasoning_bytes: assistant_reasoning.len() as u32,
                    }))
                    .await?;
            }
            let has_text = !assistant_text.trim().is_empty();
            // 预算看时间不看次数：窗口（`stream_cut_window_secs`，默认 120s，0 = 不重试）内
            // 能恢复就恢复；窗口从本 Run 第一次断流起算，不逐轮重置。
            let window = router_read(&deps).await.stream_cut_window_secs();
            let now = std::time::Instant::now();
            let deadline = *stream_cut_deadline
                .get_or_insert_with(|| now + std::time::Duration::from_secs(window));
            let within_window = window > 0 && now < deadline;
            if !pending_tools.is_empty() {
                // 完整调用已经拿到：断流不影响这一轮，照常执行（不重试，避开重复副作用）。
                warn!(
                    run_id,
                    error = %detail,
                    tools = pending_tools.len(),
                    "model stream cut after complete tool calls; executing them"
                );
            } else if within_window {
                // 递增退避：瞬断的网关不能被我们打成热循环（500ms → 8s 封顶）。
                let delay = std::time::Duration::from_millis(
                    (500u64 << (stream_cut_retries - 1).min(4)).min(8_000),
                );
                warn!(
                    run_id,
                    attempt = stream_cut_retries,
                    window_secs = window,
                    bytes = assistant_text.len(),
                    error = %detail,
                    "model stream cut; retrying the turn"
                );
                tokio::time::sleep(delay).await;
                if has_text {
                    // 已经流出的正文撤不回来：当作一轮 assistant 消息回灌，要求模型接着写。
                    messages.push(
                        ChatMessage::assistant(assistant_text.clone())
                            .with_reasoning(assistant_reasoning.as_str())
                            .with_reasoning_signature(assistant_reasoning_signature.as_str())
                            .with_redacted_thinking(assistant_redacted_thinking.clone()),
                    );
                    messages.push(ChatMessage::user(STREAM_CUT_CONTINUE_NUDGE));
                    deps.store.replace_messages(run_id, &messages)?;
                }
                // 零输出就用原样的历史重发（不额外插消息）。
                continue 'run_turn;
            } else if has_text {
                warn!(
                    run_id,
                    attempts = stream_cut_retries,
                    window_secs = window,
                    "model stream kept getting cut; delivering partial answer"
                );
                assistant_text.push_str(STREAM_CUT_MARKER);
            } else if stream_cut_fallback_tried {
                // 零输出 + 窗口用完 + 换模型也试过了：按可重试的模型故障收场
                // （客户端错误码仍是 model_error，但文案会说明是流中断）。
                warn!(
                    run_id,
                    attempts = stream_cut_retries,
                    window_secs = window,
                    error = %detail,
                    "model stream kept getting cut with no output; giving up"
                );
                return Err(AgentError::ModelRetryable(format!(
                    "{detail} (stream cut; {} attempts in {window}s window)",
                    stream_cut_retries
                )));
            } else {
                // 零输出 + 窗口用完：最后交给回退链搏一次换模型。
                stream_cut_fallback_tried = true;
                pending_model_retryable = Some(detail.clone());
                continue 'run_turn;
            }
        }

        if output_truncated {
            truncation_continues += 1;
            // 截断点上的工具参数 JSON 必然不完整：丢弃半截调用（绝不执行半截参数），已产出的
            // 正文保留，交给模型续写或分步重做。
            let truncated_tool_calls = pending_tools.len();
            pending_tools.clear();
            let has_partial_text = !assistant_text.trim().is_empty();
            if truncation_continues <= MAX_TRUNCATION_CONTINUES {
                warn!(
                    run_id,
                    attempt = truncation_continues,
                    bytes = assistant_text.len(),
                    truncated_tool_calls,
                    "model output hit max_tokens; continuing generation"
                );
                // 正文非空才回灌 assistant 消息；纯工具调用被截断时没有正文可续，只发纠正指令。
                if has_partial_text {
                    messages.push(
                        ChatMessage::assistant(assistant_text.clone())
                            .with_reasoning(assistant_reasoning.as_str())
                            .with_reasoning_signature(assistant_reasoning_signature.as_str())
                            .with_redacted_thinking(assistant_redacted_thinking.clone()),
                    );
                }
                // 工具参数被截断 vs 正文被截断，走不同的纠正指令（见两常量注释）。
                messages.push(ChatMessage::user(if truncated_tool_calls > 0 {
                    TRUNCATED_TOOL_CALL_NUDGE
                } else {
                    TRUNCATED_CONTINUE_NUDGE
                }));
                deps.store.replace_messages(run_id, &messages)?;
                continue 'run_turn;
            }
            if has_partial_text {
                warn!(
                    run_id,
                    attempts = truncation_continues,
                    "model kept hitting max_tokens; delivering partial answer"
                );
                assistant_text.push_str(TRUNCATED_MARKER);
            }
        } else {
            truncation_continues = 0;
        }

        if pending_tools.is_empty() {
            if !host_bootstrap_done
                && auto_mode
                && tool_calls_used == 0
                && !tool_defs.is_empty()
                && nudge_tool_use
            {
                host_bootstrap_done = true;
                pending_tools = crate::bootstrap_explore::plan(&user_prompt, &hints, &workspace);
            }
        }

        if pending_tools.is_empty() {
            // 正文为空的「完成」不是完成：reasoning 被截断 / 流被静默掐断时模型可能一个字
            // 都没留。另一种是模型已宣告要调工具（ToolCallStreaming）却没交出任何完整
            // 调用——参数分片丢了，旧行为会执行空参调用然后静默收尾。两种都不能直接
            // 收场：本轮没有落库任何东西，重试不会重放已发出的 assistant 文本；
            // 连续 2 次仍失败才带说明收场，至少让父任务的摘要能解释原因。
            let incomplete_tool_call = saw_tool_streaming;
            if assistant_text.trim().is_empty() || incomplete_tool_call {
                if output_truncated {
                    // 因输出上限截断且没有任何正文：这不是「模型返回空回答」。零信息重试只会
                    // 逐字复现同一段超长输出（确定性解码下必然复现），所以带说明收场、不重试。
                    warn!(
                        run_id,
                        attempts = truncation_continues,
                        "output truncated with no text after retries; finishing with note"
                    );
                    assistant_text = format!(
                        "(stopped: output exceeded the max output token limit {truncation_continues} \
                         times without producing content; the write/edit was too large for one turn)"
                    );
                } else {
                    empty_final_retries += 1;
                    if empty_final_retries <= 2 {
                        warn!(
                            run_id,
                            attempt = empty_final_retries,
                            reasoning_bytes = assistant_reasoning.len(),
                            incomplete_tool_call,
                            "model stream ended with empty answer or incomplete tool call; retrying"
                        );
                        continue;
                    }
                    warn!(
                        run_id,
                        attempts = empty_final_retries,
                        "model kept returning empty answers; finishing with note"
                    );
                    assistant_text = format!(
                        "(stopped: model returned an empty response {empty_final_retries} times)"
                    );
                }
            } else {
                empty_final_retries = 0;
            }
            messages.push(
                ChatMessage::assistant(assistant_text.clone())
                    .with_reasoning(assistant_reasoning.as_str())
                    .with_reasoning_signature(assistant_reasoning_signature.as_str())
                    .with_redacted_thinking(assistant_redacted_thinking.clone()),
            );
            deps.store.replace_messages(run_id, &messages)?;
            if plan_mode {
                let flow = if deps.planner.handles_externally() {
                    run_external_plan(
                        run_id,
                        &user_prompt,
                        &workspace,
                        &budget,
                        &mut messages,
                        deadline,
                        started,
                        &deps,
                        writer,
                    )
                    .await?
                } else if let Some(plan) = normalize_plan_for_proposal(&assistant_text) {
                    if let Some(nudge) = plan_proposal_nudge(&plan) {
                        if plan_clarify_nudge_sent < MAX_PLAN_CLARIFY_NUDGES {
                            plan_clarify_nudge_sent += 1;
                            messages.push(ChatMessage::user(nudge));
                            deps.store.replace_messages(run_id, &messages)?;
                            continue 'run_turn;
                        }
                        return Err(laji_core::AgentError::Model(PLAN_CLARIFY_FAIL.into()));
                    }
                    let ctx = PlanContext {
                        workspace: &workspace,
                    };
                    resolve_plan(run_id, plan, &ctx, &deps, writer).await?
                } else if !plan_has_heading(&assistant_text) {
                    // 澄清问题必须走 ask_questions；正文提问不得触发 PlanProposed。
                    if plan_clarify_nudge_sent < MAX_PLAN_CLARIFY_NUDGES {
                        plan_clarify_nudge_sent += 1;
                        messages.push(ChatMessage::user(PLAN_CLARIFY_NUDGE));
                        deps.store.replace_messages(run_id, &messages)?;
                        continue;
                    }
                    return Err(laji_core::AgentError::Model(PLAN_CLARIFY_FAIL.into()));
                } else {
                    let plan = extract_plan(&assistant_text);
                    if let Some(nudge) = plan_proposal_nudge(&plan) {
                        if plan_clarify_nudge_sent < MAX_PLAN_CLARIFY_NUDGES {
                            plan_clarify_nudge_sent += 1;
                            messages.push(ChatMessage::user(nudge));
                            deps.store.replace_messages(run_id, &messages)?;
                            continue 'run_turn;
                        }
                        return Err(laji_core::AgentError::Model(PLAN_CLARIFY_FAIL.into()));
                    }
                    let ctx = PlanContext {
                        workspace: &workspace,
                    };
                    resolve_plan(run_id, plan, &ctx, &deps, writer).await?
                };
                match flow {
                    PlanFlowOutcome::Rejected => {
                        return Err(laji_core::AgentError::Cancelled);
                    }
                    PlanFlowOutcome::Delivered => {
                        // 计划即 Run 的终点：不再等审批、不再同 Run 续跑。
                        // 用户点 Build 时由客户端拿计划正文另起一个执行 Run。
                        break;
                    }
                }
            } else if !web_claim_corrected
                && !plan_mode
                && tool_calls_used == 0
                && crate::tool_nudge::has_web_tools(&tool_defs)
                && crate::tool_nudge::claims_no_web_access(&assistant_text)
            {
                // 可判定的事实错误：工具表里有 `builtin:web_search`，模型却说没有联网。
                // 不需要猜意图，直接纠正一次；它再犯也不循环（标志一次性）。
                web_claim_corrected = true;
                messages.push(ChatMessage::user(
                    crate::tool_nudge::WEB_AVAILABLE_CORRECTION_MESSAGE,
                ));
                deps.store.replace_messages(run_id, &messages)?;
                continue;
            } else if !off_repo_nudge_sent
                && zero_tool_surface
                && !plan_mode
                && tool_calls_used == 0
                && !tool_defs.is_empty()
                && crate::tool_nudge::should_nudge_off_repo_tools(&user_prompt)
            {
                off_repo_nudge_sent = true;
                messages.push(ChatMessage::user(
                    crate::tool_nudge::OFF_REPO_TOOL_NUDGE_MESSAGE,
                ));
                deps.store.replace_messages(run_id, &messages)?;
                continue;
            } else if !tool_nudge_sent
                && auto_mode
                && tool_calls_used == 0
                && !tool_defs.is_empty()
                && nudge_tool_use
            {
                tool_nudge_sent = true;
                messages.push(ChatMessage::user(crate::tool_nudge::TOOL_USE_NUDGE_MESSAGE));
                deps.store.replace_messages(run_id, &messages)?;
                continue;
            } else if tool_nudge_sent
                && tool_calls_used == 0
                && auto_mode
                && nudge_tool_use
            {
                return Err(AgentError::Model(format!(
                    "no_tools: Auto mode requires tool calls (read/search/edit) for this task; the model returned text only. \
                     Check the configured model backend and base_url, restart the engine, then retry."
                )));
            } else if !plan_mode
                && !ask_mode
                && assistant_text_invites_user_clarification(&assistant_text)
            {
                let open_todos = deps
                    .store
                    .get_run(run_id)
                    .map(|r| todos_have_open_work(&r.todos))
                    .unwrap_or(false);
                if open_todos {
                    if exec_clarify_nudge_sent < MAX_EXECUTION_CLARIFY_NUDGES {
                        exec_clarify_nudge_sent += 1;
                        messages.push(ChatMessage::user(EXECUTION_CLARIFY_NUDGE));
                        deps.store.replace_messages(run_id, &messages)?;
                        continue 'run_turn;
                    }
                    return Err(laji_core::AgentError::Model(EXECUTION_CLARIFY_FAIL.into()));
                }
            } else if !plan_mode
                && !ask_mode
                && !text_only_next_turn
                && !output_truncated
                && !tool_defs.is_empty()
                && open_todo_continue_nudges < MAX_OPEN_TODO_CONTINUE_NUDGES
                && deps
                    .store
                    .get_run(run_id)
                    .map(|r| todos_have_open_work(&r.todos))
                    .unwrap_or(false)
            {
                // 模型没提问也没调工具就停手，但清单里仍有 pending / in_progress 项：
                // 最多催促 2 次继续执行或更新清单，避免多步任务做到一半突然结束；超限后正常收口不报错。
                open_todo_continue_nudges += 1;
                messages.push(ChatMessage::user(OPEN_TODO_CONTINUE_NUDGE));
                deps.store.replace_messages(run_id, &messages)?;
                continue 'run_turn;
            }
            let max_grind = deps.runtime.max_grind_followups;
            if max_grind > 0 && grind_followups < max_grind {
                if let Some(followup) = crate::hooks::run_run_stop_followup(
                    &deps,
                    run_id,
                    &workspace_root_str,
                    turns.saturating_add(1),
                    &assistant_text,
                )
                .await?
                {
                    grind_followups += 1;
                    messages.push(ChatMessage::user(followup));
                    deps.store.replace_messages(run_id, &messages)?;
                    continue 'run_turn;
                }
            }
            break;
        }

        normalize_tool_call_names(&mut pending_tools, &tool_defs);

        // 重复调用熔断：计数在派发前递增，被拦下的那次同样计数——否则模型每轮都能再试一次。
        let repeat_blocked: Vec<Option<String>> = pending_tools
            .iter()
            .map(|tc| super::repeat_guard::note_and_check(&mut repeat_counts, tc))
            .collect();

        let records: Vec<ToolCallRecord> = pending_tools
            .iter()
            .map(|tc| ToolCallRecord {
                id: tc.id.clone(),
                name: tc.name.clone(),
                arguments_json: tc.arguments_json.clone(),
            })
            .collect();
        let mut assistant = ChatMessage::assistant_with_tools(assistant_text, records)
            .with_reasoning(assistant_reasoning.as_str())
            .with_reasoning_signature(assistant_reasoning_signature.as_str())
            .with_redacted_thinking(assistant_redacted_thinking);
        // Persist the cursor with the calls before dispatch. The provider may reuse a call ID
        // in another turn, and events from that turn cannot establish this batch's outcome.
        assistant.tool_batch_after_seq = Some(writer.tool_batch_cursor()?);
        messages.push(assistant);
        deps.store.replace_messages(run_id, &messages)?;

        // 预算在同一轮的多个 tool call 之间也要生效：模型一次返回 N 个调用时，
        // 只在轮次开头检查会让实际调用数超出 max_tool_calls。超额的调用不执行，
        // 以 ok=false 回灌，仍成对发 ToolStarted / ToolFinished 保持事件结构。
        let plans = classify_calls(
            run_id,
            &workspace.to_string_lossy(),
            &pending_tools,
            tool_calls_used,
            &budget,
            &tools,
            &deps,
            effective_approval_mode,
            sandbox_policy,
            run_ctx.sandbox_capability.fs_write_scoped,
            preset.as_ref(),
        );
        tool_calls_used += pending_tools.len() as u32;

        // 进入工具阶段（工具执行可能很久，但只要不产生事件就会被 stage 预算兜住）。
        crate::watchdog::stage(run_id, "tool");
        let visible_results = visible_tool_results(&model_messages, &pending_tools);
        let mut i = 0;
        while i < pending_tools.len() {
            // 取消检查放在循环头：串行链里取消后不再启动下一个工具，立即收敛到终态。
            if deps.control.cancel.is_cancelled(run_id).await {
                return finish_cancelled(run_id, &deps, writer).await;
            }
            let parallel_ok =
                |p: &CallPlan| matches!(p, CallPlan::Parallel | CallPlan::Immediate { .. });
            let (results, terminal_denial) = {
                let mut exec = ToolExec {
                    run_id,
                    workspace: &workspace,
                    workspace_key: &workspace_key,
                    workspace_root_str: &workspace_root_str,
                    session_root: &session_root,
                    checkpoint_id: &checkpoint_id,
                    turn: turns.saturating_add(1),
                    deadline,
                    tools: &tools,
                    deps: &deps,
                    run_ctx: &run_ctx,
                    approval_mode,
                    sandbox_policy,
                    preset: preset.as_ref(),
                    side_rx: &mut side_rx,
                    run_changes: &mut run_changes,
                    cancel_rx: deps.control.cancel.watch(run_id).await,
                    terminal_denial: false,
                    visible_tool_results: &visible_results,
                };
                let results: Vec<(usize, ToolInvocationResult)> = if let Some(reason) =
                    repeat_blocked.get(i).and_then(|r| r.clone())
                {
                    // 熔断：不执行，但仍成对发 ToolStarted / ToolFinished，界面上的行跟正常
                    // 调用一样有始有终，只是结果是「别再发了，结果在上文」。
                    let tc = &pending_tools[i];
                    exec.emit_started(tc, writer).await?;
                    let t0 = Instant::now();
                    let r = super::tool_exec::denied(reason);
                    exec.emit_finished(tc, &r, t0.elapsed().as_millis() as u32, writer)
                        .await?;
                    i += 1;
                    vec![(i - 1, r)]
                } else if parallel_ok(&plans[i]) {
                    let mut j = i;
                    while j < plans.len()
                        && parallel_ok(&plans[j])
                        // 被熔断的调用不并进批次：它要单独发一对 started/finished，且参数
                        // 不会真的执行，混在并发组里会和「同批次同时开始」的语义冲突。
                        && repeat_blocked.get(j).is_none_or(|b| b.is_none())
                    {
                        j += 1;
                    }
                    let batch: Vec<(usize, &ModelToolCall, &CallPlan)> =
                        (i..j).map(|k| (k, &pending_tools[k], &plans[k])).collect();
                    let out = exec.run_parallel_batch(batch, writer).await?;
                    i = j;
                    out
                } else {
                    let CallPlan::Serial { approval } = &plans[i] else {
                        unreachable!("non-parallel plans are Serial");
                    };
                    let tc = &pending_tools[i];
                    let r = if tc.name == ASK_QUESTIONS_TOOL {
                        exec.emit_started(tc, writer).await?;
                        tokio::task::yield_now().await;
                        let t0 = Instant::now();
                        let r = handle_ask_questions(run_id, tc, deadline, &deps, writer).await?;
                        exec.emit_finished(tc, &r, t0.elapsed().as_millis() as u32, writer)
                            .await?;
                        r
                    } else {
                        exec.run_serial(tc, approval.as_ref(), writer).await?
                    };
                    i += 1;
                    vec![(i - 1, r)]
                };
                (results, exec.terminal_denial)
            };
            while let Ok((cfg, usage)) = desktop_usage_rx.try_recv() {
                let cost = router_read(&deps).await.cost_micros(&cfg, &usage);
                total_usage.record(run_id, &deps, &cfg, &usage, cost, "desktop_observer");
            }
            text_only_next_turn |= deps.context.text_only_after_terminal_tool && terminal_denial;
            // 结果按模型给出的原顺序回灌（并发批次内部完成顺序无关）。
            for (idx, result) in results {
                messages.push(ChatMessage::tool_result(
                    pending_tools[idx].id.clone(),
                    result.output,
                ));
                milestone_compact
                    .note_tool_finished(tools.kind_of(&pending_tools[idx].name), result.ok);
                if stage == RunModelStage::Explore
                    && router_read(&deps).await.has_stage_routing()
                    && result.ok
                    && tools
                        .kind_of(&pending_tools[idx].name)
                        .is_some_and(|k| k != ToolKind::ReadOnly)
                {
                    stage = RunModelStage::Execute;
                    let next = router_read(&deps).await.stage_model(stage, &model);
                    if next.label() != model.label() {
                        writer
                            .emit(Payload::ModelFallback(ModelFallback {
                                from_profile: model.profile.clone(),
                                to_profile: next.profile.clone(),
                                reason: "by_stage: explore→execute".into(),
                                from_model: model.label(),
                                to_model: next.label(),
                            }))
                            .await?;
                        deps.store.update_run_model(run_id, &next)?;
                        fallback.set_current(&next);
                        run_ctx.set_supports_vision(next.supports_vision);
                        model = next;
                    }
                }
            }
        }

        // 媒体回灌与落库都放在**整轮工具结束之后**：媒体注入的 `user` 消息若落在批次
        // 之间，会把「assistant tool_calls → 结果」的紧邻区切开（后面批次的结果排到注入
        // 消息之后），严格网关直接 400，而这份历史又会被 persist 成下一轮的重放源。
        let pending_media = run_ctx.take_pending_tool_media();
        if !pending_media.is_empty() {
            media_turn::merge_tool_media_into_messages(
                &mut messages,
                &workspace,
                &pending_media,
                &model,
                &deps.context.media.to_limits(),
                deps.context.vision_fallback.mode,
                &laji_media::FrameExtractConfig {
                    ffmpeg: deps.context.media.ffmpeg.clone(),
                    frames: deps.context.media.video_frames,
                    max_edge: deps.context.media.video_frame_max_edge,
                },
                writer,
            )
            .await?;
        }
        // 落库前再兜一次配对，任何注入路径把结果挤出紧邻区都在这里收敛。
        laji_core::enforce_tool_pairing(&mut messages);
        deps.store.replace_messages(run_id, &messages)?;
        if deps.control.cancel.is_cancelled(run_id).await {
            return finish_cancelled(run_id, &deps, writer).await;
        }
    }

    // 计划 Run 到交付计划就结束：不再发 `PlanResolved`。那份事件原本用来告诉客户端
    // 「已批准、续接 Run 是哪一个」；现在执行由客户端自己发起 Build，计划卡保持待决定。

    // 先推终态，避免 persist / memory 阻塞客户端「1 Working」与 composer。
    deps.store.update_run_status(run_id, RunStatus::Completed)?;
    writer.status(ProtoRunStatus::Completed).await?;

    // 汇总在 Metrics 之前：客户端按「先文件清单、后指标」渲染（终态已在上行发出）。
    // 失败 / 取消路径不发汇总——逐次的 FilesChanged 事件已足够定位改动与 checkpoint。
    if !run_changes.is_empty() {
        writer
            .emit(Payload::FilesChanged(files_changed_event(
                &checkpoint_id,
                &aggregate_changes(&run_changes),
                true,
            )))
            .await?;
    }

    writer
        .emit(Payload::Metrics(RunMetrics {
            input_tokens: total_usage.input_tokens,
            output_tokens: total_usage.output_tokens,
            tool_calls: tool_calls_used,
            wall_ms: started.elapsed().as_millis() as u32,
            cost_usd_micros: total_usage.cost_usd_micros,
            cache_read_tokens: total_usage.cache_read_tokens,
            cached: total_usage.cached,
            profile: model.profile.clone(),
            model_calls: total_usage.model_calls,
        }))
        .await?;

    let aggregated = aggregate_changes(&run_changes);
    let allow_memory_writes = memory_policy.allows_writes();
    let digest_note = match laji_core::persist_session_summary(
        deps.store.as_ref(),
        allow_memory_writes.then_some(deps.memory.as_ref()),
        &workspace,
        run_id,
        RunStatus::Completed,
        &aggregated,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        deps.context.session_memory_auto_remember && allow_memory_writes,
        None,
    ) {
        Ok(note) => note,
        Err(e) => {
            warn!(run_id, error = %e, "failed to persist workspace session summary");
            None
        }
    };
    if let Some(note) = digest_note {
        writer
            .emit(Payload::MemoryWritten(MemoryWritten {
                action: "digest".into(),
                outcome: "appended".into(),
                note,
                entry_id: String::new(),
                reason: String::new(),
            }))
            .await?;
    }

    // 抽取用的模型：默认走路由器的摘要档（轻量、便宜），可用 `[memory] extract_llm_model`
    // 指定 profile 名覆盖。`MemoryMode::Off` 时严格跳过全部 Run 末记忆抽取与落盘。
    if allow_memory_writes {
        let extract_config = deps.memory_policy.fact_extract.clone();
        let call_model: Option<Arc<crate::memory_induction::ModelCaller>> =
            if extract_config.enabled {
                let router = deps.router.read().await;
                let mut extract_model = router.summarize_model(&model);
                let wanted = extract_config.model.trim();
                if !wanted.is_empty() {
                    match router.profile(wanted) {
                        Some(profile) => extract_model = profile.clone(),
                        None => extract_model.model_id = wanted.to_string(),
                    }
                }
                drop(router);
                Some(Arc::from(crate::memory_extract::extract_model_caller(
                    deps.model_client.clone(),
                    extract_model,
                )))
            } else {
                None
            };
        crate::memory_service::post_run_memory_maintenance(
            deps.memory.clone(),
            deps.store.clone(),
            deps.bus.clone(),
            deps.runtime.stream_limits(),
            workspace_key.clone(),
            workspace.clone(),
            run_id.to_string(),
            deps.memory_policy.clone(),
            extract_config,
            call_model,
        );
    }

    info!(run_id, turns, tool_calls_used, "run completed");
    deps.control.cancel.remove(run_id).await;
    deps.tool_cancel.close(run_id).await;
    deps.control.approvals.forget_run(run_id).await;
    deps.bus.close_run(run_id).await;
    Ok(())
}
/// 领域 [`IntentRouteTier`] → protobuf 枚举值。
fn intent_route_tier_to_proto(tier: IntentRouteTier) -> i32 {
    use laji_protocol::v1::IntentRouteTier as ProtoTier;
    match tier {
        IntentRouteTier::Unspecified => ProtoTier::Unspecified as i32,
        IntentRouteTier::Explicit => ProtoTier::Explicit as i32,
        IntentRouteTier::Rule => ProtoTier::Rule as i32,
        IntentRouteTier::Llm => ProtoTier::Llm as i32,
        IntentRouteTier::Merged => ProtoTier::Merged as i32,
    }
}

/// 发给模型的工具列表。Auto/Debug 全程暴露 read + write + execute；
/// Plan/ReadOnly 的只读边界由 [`resolve_run_tools`] 在 registry 层处理，不在此按 stage 二次过滤。
/// `[model.routing.by_stage]` 仅切换模型 profile（explore→execute），不锁工具。
fn tool_definitions_for_stage(
    tool_defs: &[ToolDefinition],
    _stage: RunModelStage,
    _approval_mode: ApprovalMode,
    slim: bool,
) -> Vec<ToolDefinition> {
    if slim {
        slim_tool_definitions(tool_defs)
    } else {
        tool_defs.to_vec()
    }
}

/// 模型偶发返回 wire 名（如 `builtin__apply_patch`）或短别名；执行前统一为内部名。
fn normalize_tool_call_names(calls: &mut [ModelToolCall], tool_defs: &[ToolDefinition]) {
    for tc in calls.iter_mut() {
        if tool_defs.iter().any(|d| d.name == tc.name) {
            continue;
        }
        if let Some(internal) = laji_core::internal_tool_name_from_wire(&tc.name, tool_defs) {
            tc.name = internal;
        }
    }
}

/// 预算触顶暂停：客户端展示 Resume 条，用户手动续跑。
/// `WallClock` 时 `tool_calls_used`/`max_tool_calls` 复用为「秒数上限」（两值相等），
/// 客户端按 `limit_kind` 选择文案。
async fn emit_budget_limit_reached(
    writer: &mut RunEventWriter,
    tool_calls_used: u32,
    max_tool_calls: u32,
    limit_kind: BudgetLimitKind,
) -> AgentResult<()> {
    writer
        .emit(Payload::BudgetLimitReached(BudgetLimitReached {
            tool_calls_used,
            max_tool_calls,
            limit_kind: limit_kind as i32,
        }))
        .await?;
    Ok(())
}

/// 「模式降级」的**唯一**实现：无人值守定时任务没有人在键盘前，`Plan` 的计划门
/// 无法被批准，故降级为 `Auto`；其余模式原样返回。
///
/// 全文件（以及两个 crate 的边界）只允许通过本函数决定"这个 Run 实际是什么模式"。
/// 任何把 `ApprovalMode` 摊平成一组独立布尔、再让下游自行组合的写法，
/// 都会重新制造出"prompt 端与 policy 端对同一 Run 得出相反权限"的缺陷（A#14）。
fn reduce_approval_mode(mode: ApprovalMode, unattended_scheduled: bool) -> ApprovalMode {
    if unattended_scheduled && mode == ApprovalMode::Plan {
        ApprovalMode::Auto
    } else {
        mode
    }
}

/// 把 Run 的 [`SandboxPolicy`] 落到**执行层**。
///
/// `Unrestricted` 是用户对「不限于工作区」的显式选择（Composer 下拉的「完全权限」）。
/// 只放开策略层是不够的：执行层若仍套 Seatbelt / bwrap，工作区外写入会直接被内核以
/// `EPERM` 拒掉，档位就只剩一句空承诺。
///
/// 容器不动：`docker_container` 同时承担 `remote_backend` 的职责，摘掉会让远端执行失效。
fn apply_sandbox_policy(sandbox: &mut laji_core::SandboxDecision, policy: SandboxPolicy) {
    match policy.effective() {
        SandboxPolicy::Unrestricted => {
            sandbox.bwrap = false;
            sandbox.seatbelt_profile = None;
            sandbox.capability = laji_core::SandboxCapability::policy_only();
        }
        // 只读档：策略层已拒写 / 拒执行工具，这里再把执行层收成「任何路径都不给写」，
        // 让绕过策略层的入口也落不了盘。bwrap 暂未跟随（Linux 上仍由策略层保证）。
        SandboxPolicy::ReadOnly
            if sandbox.capability.isolation == laji_core::IsolationKind::MacosSeatbelt =>
        {
            sandbox.seatbelt_profile =
                Some(laji_tools::sandbox::macos_seatbelt::read_only_profile());
        }
        _ => {}
    }
}

#[cfg(test)]
mod sandbox_policy_tests {
    use super::*;

    fn seatbelt_decision() -> laji_core::SandboxDecision {
        laji_core::SandboxDecision {
            seatbelt_profile: Some("(version 1)\n(deny default)".into()),
            capability: laji_core::SandboxCapability::of(laji_core::IsolationKind::MacosSeatbelt),
            ..Default::default()
        }
    }

    #[test]
    fn unrestricted_drops_exec_layer_isolation() {
        let mut d = seatbelt_decision();
        apply_sandbox_policy(&mut d, SandboxPolicy::Unrestricted);
        assert!(d.seatbelt_profile.is_none(), "完全权限不该再套 Seatbelt");
        assert!(!d.capability.fs_write_scoped);
    }

    #[test]
    fn workspace_scoped_keeps_profile() {
        let mut d = seatbelt_decision();
        apply_sandbox_policy(&mut d, SandboxPolicy::WorkspaceScoped);
        assert!(d.seatbelt_profile.is_some(), "工作区档位必须保留内核边界");
        assert!(d.capability.fs_write_scoped);
    }

    /// 未指定按 `WorkspaceScoped` 生效，不能顺带把沙箱摘掉。
    #[test]
    fn unspecified_stays_workspace_scoped() {
        let mut d = seatbelt_decision();
        apply_sandbox_policy(&mut d, SandboxPolicy::Unspecified);
        assert!(d.seatbelt_profile.is_some());
    }

    /// 只读档必须在内核层也收窄：策略层是唯一防线时，任何绕过它的入口都能落盘。
    #[test]
    fn read_only_narrows_seatbelt_profile() {
        let mut d = seatbelt_decision();
        apply_sandbox_policy(&mut d, SandboxPolicy::ReadOnly);
        let p = d.seatbelt_profile.expect("只读档仍须保留内核边界");
        assert!(
            !p.contains("(allow file-write*"),
            "只读档不得放行路径写：{p}"
        );
        assert!(p.contains("(literal \"/dev/null\")"), "设备写必须保留：{p}");
        assert!(d.capability.fs_write_scoped, "仍应声明有文件系统边界");
    }

    /// 没有执行层隔离时（降级为 policy_only），只读档不得凭空造出 profile。
    #[test]
    fn read_only_without_exec_layer_is_untouched() {
        let mut d = laji_core::SandboxDecision::default();
        apply_sandbox_policy(&mut d, SandboxPolicy::ReadOnly);
        assert!(d.seatbelt_profile.is_none());
    }
}

#[cfg(test)]
mod mode_reduction_tests {
    use super::*;

    /// 只有「Plan + 无人值守」这一种组合会降级；其余一律原样透传。
    #[test]
    fn plan_is_downgraded_only_when_unattended() {
        assert_eq!(
            reduce_approval_mode(ApprovalMode::Plan, true),
            ApprovalMode::Auto
        );
        assert_eq!(
            reduce_approval_mode(ApprovalMode::Plan, false),
            ApprovalMode::Plan
        );
    }

    #[test]
    fn other_modes_pass_through_untouched() {
        for mode in [
            ApprovalMode::Ask,
            ApprovalMode::Auto,
            ApprovalMode::ReadOnly,
            ApprovalMode::Debug,
        ] {
            assert_eq!(
                reduce_approval_mode(mode, true),
                mode,
                "{mode:?} must not be rewritten by the unattended flag"
            );
            assert_eq!(reduce_approval_mode(mode, false), mode);
        }
    }

    /// 降级后的值必须仍是合法模式 —— 下游不再有"无模式"这个状态可落。
    #[test]
    fn downgrade_output_is_always_a_concrete_mode() {
        let all = [
            ApprovalMode::Ask,
            ApprovalMode::Auto,
            ApprovalMode::ReadOnly,
            ApprovalMode::Plan,
            ApprovalMode::Debug,
        ];
        for mode in all {
            for unattended in [false, true] {
                let out = reduce_approval_mode(mode, unattended);
                assert!(all.contains(&out));
            }
        }
    }
}
