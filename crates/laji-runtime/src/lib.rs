//! # laji-runtime
//!
//! Agent **引擎层**：Loop 编排、Run 控制面、Hook、事件 egress。
//!
//! ## 运行时三分法
//!
//! | 层 | 模块 | 职责 |
//! |----|------|------|
//! | Command Ingress | [`control`] | Cancel / Approve 进入 Run |
//! | Runtime Core | [`loop`] | LLM ↔ Policy ↔ Tool（内核，不可插件替换） |
//! | Hook | [`hooks`] | 生命周期挂点（可 Deny / 改参） |
//! | Event Egress | [`events`] | RunEvent 持久化 + broadcast + 只读订阅 |
//!
//! 依赖方向：本 crate 不依赖 `store` / `model` 具体实现，由 `lajid` 注入。

mod audit;
mod checkpoint;
mod compaction;
mod context_engine;
pub mod context_gates;
mod context_pipeline;
mod control;
mod desktop;
#[cfg(any(windows, test))]
mod desktop_windows;
mod memory_extract;
mod memory_induction;
mod memory_service;
pub use memory_extract::{
    extract_model_caller, extract_prompt, known_memory_block, parse_extract_output,
    run_fact_extract, transcript_of, ExtractAction, ExtractedFact, FactExtractConfig,
    FactExtractOutcome, EXTRACT_WRITER,
};
pub use memory_induction::{
    day_bucket, due_decision, model_caller, no_model_caller, run_induction_once, should_run_now,
    single_flight, spawn_idle, try_acquire, CandidateEvidence, CandidateRow, IdleSample,
    InductionAuditContext, InductionConfig, InductionDeps, InductionOutcome, InductionQueue,
    InductionSkip, InductionWatermark, LaneCounts, ModelCaller, ModelFuture, PromotedEntry,
    SingleFlight, IDLE_TICK, INDUCTION_WRITER,
};
mod events;
mod executor;
mod harness;
mod hooks;
mod r#loop;
mod loop_backend;
mod media_caption;
mod media_turn;
#[cfg(test)]
mod mock_model;
mod model_cache;
mod model_interaction_log;
pub mod orchestrator;
pub use orchestrator::resolve_root_run_id;
mod cite_coverage;
mod mode_flow;
mod plan;
/// Plan 归档：计划落盘为工作区内真实的 `.laji/plans/*.plan.md`。
pub mod plan_archive;
mod preset;
mod read_content_cache;
mod read_overlap;
mod run_continue;
mod security;
mod session_tool_cache;
mod side_spill;
mod stream_guard;
mod subagent;
mod surface_projector;
mod write_guard;
pub use subagent::{SubagentPendingRegistry, SubagentSteerRegistry};

mod expert_apply;
mod run_capabilities;
mod token_meter;
mod tool_surface;
/// Run 进度心跳 + 独立看门狗（不依赖 async worker）。见模块文档。
pub mod watchdog;
pub use expert_apply::{
    apply_manifest, ensure_expert_tools_non_empty, load_expert_capabilities,
    merge_expert_model_preset,
};
mod bootstrap_explore;
mod tool_nudge;

pub use laji_intent::{refine_query, RefinedQuery};

pub use audit::{AuditLog, AuditLogSecuritySink};
pub use checkpoint::{aggregate_changes, checkpoint_label, restore_for_terminal_run};
pub use compaction::{
    is_context_overflow_error_message, CompactResult, CompactionArchiveSnapshot, CompactionConfig,
    CompactionOutcome, CompactionPipeline, PreCompactReport, SUMMARY_MARKER,
};
pub use context_engine::ContextEngine;
pub use context_pipeline::ContextPipeline;
pub use control::{
    ApprovalRegistry, ApprovalTicket, ControlDispatchResult, Decision, RunControlPlane,
};
pub use events::{
    stored_to_proto, stored_to_proto_with_limits, CancelRegistry, EventBus,
    EventSubscriberRegistry, EventSubscription, RunEventSubscriber, RunEventWriter,
    ToolCancelRegistry,
};
pub use executor::{RunExecutor, StartRunParams, WorkspaceGovernanceFactory};
pub use harness::{HarnessRegistry, RunPresetResolution};
pub use hooks::{AllowAllHookGuard, CommandHook, HookGuard, HookRunner, SecurityHookGuard};
pub use laji_edit::{RestoreReport, RestoreStatus, RestoredFile};
pub use loop_backend::{LoopBackend, StandardLoopBackend};
pub use mode_flow::{handle_ask_questions, is_mode_flow_tool};
pub use model_cache::CachedModelClient;
pub use model_interaction_log::{wrap_model_client_with_interaction_log, LoggingModelClient};
pub use plan::{
    continuation_prompt, extract_plan, extract_plan_step_contents, normalize_plan_for_proposal,
    plan_executes_after_approve, plan_has_embedded_confirmation, plan_has_heading,
    plan_proposal_nudge, seed_todos_from_plan_markdown, MAX_PLAN_CLARIFY_NUDGES, PLAN_CALL_ID,
    PLAN_CLARIFY_FAIL, PLAN_CLARIFY_NUDGE, PLAN_EMBEDDED_CONFIRM_NUDGE, PLAN_MISSING_STEPS_NUDGE,
};
pub use r#loop::{RunDeps, RunRequest};
pub use read_content_cache::ReadContentCache;
pub use read_overlap::{merge_read_outputs, ReadOverlapPlan, ReadOverlapTracker};
pub use run_capabilities::{resolve_run_tools, ResolveRunToolsInput};
pub use run_continue::{is_silent_continue_prompt, silent_continuation_prompt};
pub use security::SecuritySlot;
pub use session_tool_cache::{resolve_session_root, SessionToolCache};
pub use stream_guard::{
    clamp_proto_run_event_for_send, clip_payload, prepare_payload, prepare_proto_run_event,
    sanitize_stored_payload_json,
};
pub use surface_projector::{SurfaceProjection, SurfaceProjector};
pub use token_meter::{log_revision, replay_meter_actions};
#[allow(deprecated)]
pub use tool_surface::apply_tool_surface;
