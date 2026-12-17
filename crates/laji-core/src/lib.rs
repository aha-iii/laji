//! # laji-core
//!
//! Laji 的 **领域层 + Port（端口）traits**：不含 HTTP、gRPC、SQL 等 IO。
//!
//! ## 分层定位
//!
//! - **Domain**：[`message`](domain/message)、[`run`](domain/run) — 与 LLM 对话、Run 生命周期相关的稳定类型。
//! - **Ports**：[`ports`] — 向外围 adapter（tools/model/store/policy）开放的扩展接口。
//! - **Workspace**：[`workspace`] — 路径 canonical 与 workspace 沙箱边界。
//! - **Config**：[`config`] — 本地配置文件路径与解析（不含 secret 持久化）。
//!
//! ## 依赖方向
//!
//! 仅允许被上层 crate 依赖；本 crate **禁止** 依赖 `runtime`、`tools`、`store` 等。

pub mod blocking;
pub mod config;
pub mod domain;
pub mod dsml;
pub mod error;
pub mod evidence;
pub mod governance;
pub mod harness;
pub mod harness_preset;
pub mod mcp_http_url;
pub mod memory;
pub mod memory_ops_log;
pub mod model_routing;
pub mod ports;
pub mod prompt_markers;
pub mod read_contract;
pub mod session_digest;
pub mod stream_limits;
pub mod sync_plan;
pub mod text;
pub mod tool_schema;
pub mod transport;
pub mod user_rules;
pub mod websearch;
pub mod win_process;
pub mod workspace;
pub mod workspace_agent;
pub mod workspace_config;

// --- 稳定 re-export（便于上层 use laji_core::ChatMessage） ---
pub use config::{
    audit_log_path, config_dir, config_file_path, data_dir, default_shell_allowlist, index_db_path,
    load_config_file, mens0_db_path, model_interactions_dir, pid_path, runtime_dir, socket_path,
    state_db_path, AgentConfigFile, ArchiveToolsSection, BrowserToolsSection, CapabilitiesSection,
    CapabilityPreset, ChatSurfaceSection, ContextInjectionMode, ContextSection, DaemonSection,
    DeleteBudgetSection, EgressSection, GatesSection, HintMode, HintsSection, ImageToolsSection,
    IndexSection, IntentRoutingSection, LintsToolsSection, McpAuthConfig, McpSection,
    McpServerConfig, McpTransportKind, MediaSection, MemoryBackend, MemoryInjectionMode,
    MemorySection, ModelAdapterSection, ModelCacheSection, ModelProfile, ModelSection,
    NotebookToolsSection, PermissionsSection, PlannerBackendKind, PlannerSection,
    PreQueryToolCompress, RagSection, RetryClasses, RoutingSection, RuntimeSection,
    SecurityGatesSection, SecurityProtectedSection, SecuritySection, ShellGuardSection,
    ShellSection, SupplyChainSection, SystemOpsSection, TodosHintSection, ToolsSection,
    VideoToolsSection, VisionFallbackSection, WebToolsSection, WindowsShell, LEGACY_PROFILE_NAME,
};
pub use domain::approval::ApprovalDecision;
pub use domain::expert::ExpertSelection;
pub use domain::handoff::{HandoffFact, HandoffPack};
pub use domain::hint::{HintDecisions, TodosHintDecision};
pub use domain::intent::{IntentRouteDecision, IntentRouteInput, IntentRouteTier, QueryIntent};
pub use domain::media::{
    ArchiveFormat, MediaBundle, MediaHint, MediaKind, MediaLimits, MediaRejectReason,
    MediaRejection, MediaSource, ResolvedImage, ToolMediaOutcome, ToolMediaSource,
    VisionFallbackMode,
};
pub use domain::memory_entry::{
    MemoryEntry, MemoryIngestReport, MemorySource, MemoryWriteOutcome, MemoryWriteRequest,
    GLOBAL_WORKSPACE_ID,
};
pub use domain::message::{
    enforce_tool_pairing, repair_dangling_tool_calls, ChatMessage, ContentPart, ImageSource, Role,
    ToolCallRecord,
};
pub use domain::run::{
    RunBudget, RunKind, RunRecord, RunStatus, StoredRunEvent, TodoItem, TodoStatus,
};
pub use domain::run_command::{RunCommand, ToolPicksOverride};
pub use domain::run_phase::RunPhase;
pub use domain::session_episode::{SessionCoverageRef, SessionEpisodeCommit};
pub use domain::session_memory::WorkspaceSessionSummary;
pub use domain::system_prompt::{
    ContributorTrust, PromptProfileId, SectionSlot, StaticPromptOptions, SystemPromptInput,
};
pub use domain::tool_surface::{ToolSurface, COMPANION_TOOL_NAMES};
pub use dsml::{
    contains_dsml_marker, find_dsml_invokes, strip_dsml_blocks, DsmlInvoke, DsmlParam,
    DsmlStreamFilter, DSML_TOKEN,
};
pub use error::{AgentError, AgentResult};
pub use evidence::{
    format_spill_body, format_spill_reference, is_side_channel_bypass,
    is_tool_results_artifact_rel_path, is_tool_results_source_dump, kind_of_tool,
    read_tool_artifact_path_from_args, side_harness_origin_label, skip_extractive_for_tool,
    skip_prune_for_tool, spill_artifact_rel_path_from_reference,
    spill_call_id_from_artifact_rel_path, spill_relative_path, spill_total_bytes_from_reference,
    EvidenceKind, SideSpillLimits, LOCATE_DEFAULT_MAX_ENTRIES, READ_TOOL_ARTIFACT,
    SEARCH_DEFAULT_MAX_RESULTS, SEARCH_HARD_CAP_MAX_RESULTS, TOOL_RESULTS_SUBDIR,
};
pub use governance::{ResolvedPreset, ToolPattern};
pub use harness::{DEFAULT_LOOP_BACKEND, DEFAULT_TOOL_PROVIDERS};
pub use harness_preset::{
    HarnessPresetCatalog, HarnessPresetEntry, HarnessPresetError, HarnessRunPatch,
};
pub use mcp_http_url::validate_mcp_http_url;
pub use memory_ops_log::{
    append_memory_ops, append_memory_ops_for_session, init_memory_ops_enabled, memory_ops_dir,
    memory_ops_path, read_memory_ops_session, session_memory_ops_basename,
    set_memory_backend_label, MemoryOpsRecord,
};
pub use model_routing::{
    ModelPrices, ModelRequest, ModelRouter, PriceTable, RunModelStage, AUTO_PROFILE_NAME,
};
pub use ports::checkpoint::{
    current_run, CheckpointInfo, CheckpointStore, FileChange, FileChangeKind, RunContext,
    RunSideEvent, SnapshotEntry, SnapshotState, ToolInterrupt, ToolInterruptKind, CURRENT_RUN,
    MAX_SNAPSHOT_BYTES,
};
pub use ports::context_gate::{
    ClearContext, ClearGate, ClearOutcome, ClearRecord, GateKind, GateRegistry, PullContext,
    PullGate, PushContext, PushGate, PushOutput, PUSH_OMIT_MARKER,
};
pub use ports::context_layer::ContextLayer;
pub use ports::governance::{GovernanceEngine, GovernanceOutcome, SwappableGovernance};
pub use ports::intent_router::IntentRouterPort;
pub use ports::media::{DecodeOutcome, MediaDecodeError, MediaDecoder};
pub use ports::memory::{DeferDecision, DeferredMemory, MemoryStore};
pub use ports::model::{
    ModelAdapterCaps, ModelChunk, ModelClient, ModelConfig, ModelStream, ModelToolCall, TokenUsage,
    STREAM_CUT_PREFIX,
};
pub use ports::model_log::{current_model_log_context, ModelLogContext, MODEL_LOG_CTX};
pub use ports::planner::{ExternalPlanRequest, ExternalPlanResponse, PlannerClient};
pub use ports::policy::{
    ApprovalMode, MemoryMode, PolicyDecision, PolicyEngine, PolicyRequest, SandboxPolicy,
};
pub use ports::retrieval::{
    RetrievalBackend, RetrievalBudget, RetrievalHit, RetrievalQuery, RetrievalSource,
};
pub use ports::run_hook::{HookContext, HookEvent, HookOutcome, RunHook};
pub use ports::runtime_backend::{RuntimeBackend, RuntimeHandle, RuntimeSpec};
pub use ports::sandbox::{
    IsolationKind, SandboxCapability, SandboxDecision, SandboxMode, SandboxPort,
};
pub use ports::store::{
    CompactionArchiveRecord, SessionStore, UsageGroupBy, UsageQuery, UsageRecord, UsageRow,
};
pub use ports::subagent::{
    AgentGraphStore, AgentSpawnEdge, SubagentExecutionMode, SubagentFactInput, SubagentIsolation,
    SubagentJobStatus, SubagentJobView, SubagentKind, SubagentListFilter, SubagentOutcome,
    SubagentRequest, SubagentService, SubagentSpawnMode, SubagentSpawnRequest, SubagentSpawner,
};
pub use ports::system_prompt::{PromptSectionContributor, SystemPromptComposerPort};
pub use ports::tool::{Tool, ToolDefinition, ToolInvocationResult, ToolKind};
pub use ports::tool_provider::{tool_matches_any_provider, tool_matches_provider, ToolProvider};
pub use prompt_markers::{
    is_synthetic_user_message, DYNAMIC_CONTEXT_PREFIX, RECITATION_PREFIX, SUMMARY_MARKER,
    SYNTHETIC_USER_MESSAGE_PREFIXES,
};
pub use read_contract::{
    apply_char_budget, fact_footer, is_scratch_dump, plan_read, resolve_line_window,
    skip_extractive_read, CoveragePlan, CoverageSet, LineWindow, PageRequest, PageVerdict,
    ReadPageLimits, DEFAULT_READ_LIMIT, DEFAULT_READ_MAX_CHARS_PER_PATH, DEFAULT_READ_MIN_LIMIT,
    DEFAULT_READ_PAGE_MAX_CHARS, HARD_CAP_READ_LINES, READ_FILE_TOOL,
};
pub use session_digest::{build_session_summary, persist_session_summary, resolve_session_root};
pub use stream_limits::{
    grpc_max_payload_bytes, split_text_chunks, stream_send_cap_bytes, truncate_middle,
    StreamLimits, StreamSection, GRPC_FRAME_HEADROOM_BYTES, GRPC_MAX_MESSAGE_BYTES,
};
pub use sync_plan::{
    apply_sync_plan, SyncPlan, SyncPlanEnv, SyncPlanProfile, LOCAL_ONLY_PROFILE_NAMES,
};
pub use text::{clip_chars, truncate_chars};
pub use tool_schema::{
    flatten_tool_parameters_schema, incompatible_tool_names, internal_tool_name_from_wire,
    is_model_tool_schema_error, mcp_server_from_tool_name, normalize_tool_parameters_schema,
    parse_invalid_tool_wire_name, partition_mcp_tools_by_schema,
    prepare_and_validate_mcp_tool_parameters_schema, prepare_tool_parameters_schema,
    tool_parameters_for_wire, validate_tool_parameters_schema, wire_tool_name,
};
pub use transport::{
    endpoint_file_path, legacy_unix_endpoint, remove_endpoint_file, Endpoint, EndpointFile,
    ListenMode, Transport,
};
pub use user_rules::{
    builtin_laji_skills_dir, global_laji_skills_dir, global_user_rules_default_file,
    global_user_rules_dir, workspace_laji_skills_dir, workspace_user_rules_default_file,
    workspace_user_rules_dir, GLOBAL_USER_RULES_DIR, LAJI_BUILTIN_SKILLS_DIR, LAJI_DIR,
    LAJI_SKILLS_DIR, USER_RULES_DEFAULT_FILE, USER_RULES_DIR,
};
pub use workspace::{
    declared_write_roots, path_escapes_workspace, relative_to_workspace, resolve_in_workspace,
    resolve_read_path, resolve_write_path, validate_workspace_root, SOURCE_SEARCH_EXCLUDED_GLOBS,
};
