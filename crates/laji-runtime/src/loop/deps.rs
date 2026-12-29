//! Run 输入与共享依赖（[`RunRequest`] / [`RunDeps`]）。

use std::path::PathBuf;
use std::sync::Arc;

use laji_context::{ContextBudget, ContextHints};
use laji_core::{
    AgentGraphStore, ApprovalMode, CapabilitiesSection, ChatMessage, CheckpointStore,
    GovernanceEngine, HarnessRunPatch, IntentRouterPort, ModelClient, ModelConfig, ModelRouter,
    ResolvedPreset, RunBudget, RunKind, RuntimeSection, SandboxPolicy, SandboxPort, SessionStore,
    SubagentKind, SystemPromptComposerPort, ToolSurface, ToolsSection,
};
use laji_expert::ResolvedExpertCapabilities;
use laji_extensions::ExtensionRegistry;
use laji_intent::QueryRefinerPort;
use laji_memory::MemoryPolicy;
use laji_tools::ToolRegistry;

use crate::audit::AuditLog;
use crate::context_engine::ContextEngine;
use crate::control::RunControlPlane;
use crate::events::{EventBus, EventSubscriberRegistry, ToolCancelRegistry};
use crate::harness::HarnessRegistry;
use crate::hooks::HookRunner;
use crate::read_content_cache::ReadContentCache;
use crate::session_tool_cache::SessionToolCache;

/// 一次 Run 的输入：由 API 层校验后交给 Loop，Loop 不再做参数合法性判断。
pub struct RunRequest {
    /// 已 canonicalize 且通过 `validate_workspace_root` 的工作区根。
    pub workspace: PathBuf,
    pub user_prompt: String,
    pub hints: ContextHints,
    /// 已 `normalize_budget` 的预算（不含 0 值；`max_turns` 可为 0 = 不限）。
    pub budget: RunBudget,
    pub model: ModelConfig,
    pub approval_mode: ApprovalMode,
    /// CreateRun 锁定的沙箱策略。
    pub sandbox_policy: SandboxPolicy,
    /// 父 Run 的完整消息（含 system，Loop 会替换 system）；无父 Run 为空。
    pub history: Vec<ChatMessage>,
    /// The client requested continuation of the previous task.
    pub is_continuation: bool,
    /// Crash recovery with an unconfirmed tool outcome is a local, read-only turn.
    pub verify_interrupted_tools: bool,
    pub kind: RunKind,
    /// 子 agent 嵌套深度；根 Run 为 0。
    pub depth: u32,
    pub subagent_kind: Option<SubagentKind>,
    /// 会话根 run id：同一条 chat 链共享工具结果缓存。
    pub session_root: String,
    /// 本 Run 的 capability preset；工具列表与 governance 共用。
    pub preset: Option<ResolvedPreset>,
    /// Harness 场景 preset 覆盖（tool_surface / intent）。
    pub harness_patch: Option<HarnessRunPatch>,
    /// 非空时仅暴露所列 MCP server 的工具；空 = Agent 从全部已连接 MCP 中选用。
    pub mcp_servers: Vec<String>,
    /// protobuf `RunMode`；0 或未指定 = AGENT(1)。
    pub run_mode: i32,
    /// 工具面；与 ApprovalMode 正交。`Unspecified` + `tool_surface_explicit=false` 时由 intent 路由。
    pub tool_surface: ToolSurface,
    /// 客户端 CreateRun 显式传了非 0 的 `tool_surface`。
    pub tool_surface_explicit: bool,
    /// docker 沙箱容器名；子 Run 经 `docker exec` 跑 shell。
    pub sandbox_docker: Option<String>,
    /// Per-run expert persona selection.
    pub expert: laji_core::ExpertSelection,
    /// Composer「记忆」档位；`CreateRun` 锁定，可经 `SetRunPolicy` 热切。
    pub memory_policy: laji_core::MemoryMode,
    /// `ExpertSelection::Id` 时由 spawn 路径合成；Registry/Disabled 为 None。
    pub expert_caps: Option<ResolvedExpertCapabilities>,
    /// 桌面定时任务 id；非空 = 无人值守 job。
    pub schedule_job_id: Option<String>,
}

/// Loop 运行所需的共享依赖；均为 `Clone`（内部 Arc），由 [`crate::RunExecutor`] 派生。
#[derive(Clone)]
pub struct RunDeps {
    pub store: Arc<dyn SessionStore>,
    pub model_client: Arc<dyn ModelClient>,
    pub tools: ToolRegistry,
    pub governance: Arc<dyn GovernanceEngine>,
    pub capabilities: CapabilitiesSection,
    pub bus: EventBus,
    /// Cancel / Approve 控制面（Command Ingress）。
    pub control: RunControlPlane,
    /// 工具级中断（停止单条命令 / 转后台）；与 `control` 独立，不改变 Run 状态。
    pub tool_cancel: Arc<ToolCancelRegistry>,
    /// 插件生命周期 Hook。
    pub hooks: Arc<HookRunner>,
    /// RunEvent 只读订阅（Event Egress fan-out）。
    pub event_subscribers: Arc<EventSubscriberRegistry>,
    pub context_budget: ContextBudget,
    /// 写类工具落盘前的文件快照；每个 Run 一个 checkpoint（见 `checkpoint` 模块）。
    pub checkpoints: Arc<dyn CheckpointStore>,
    /// repo map / 预检索片段来源与对话压缩（见 `context_engine` / `compaction` 模块）。
    pub context: ContextEngine,
    /// 子 Run / 续接 Run 的事件写入器需要它；与 `RunExecutor.audit` 同一实例。
    pub audit: Option<AuditLog>,
    /// `config.toml [runtime]`。
    pub runtime: RuntimeSection,
    /// Plan 批准后续接 Run 的审批模式。
    pub plan_continuation_mode: ApprovalMode,
    /// 模型路由：回退链、子 agent / 摘要模型、价格表。
    pub router: Arc<tokio::sync::RwLock<ModelRouter>>,
    /// 同一会话内仅复用文件版本匹配的 read_file 结果。
    pub session_tool_cache: Arc<SessionToolCache>,
    /// L2：`read_file` 按文件元数据跨 session 复用。
    pub read_content_cache: Arc<ReadContentCache>,
    /// Plan 模式可插拔后端（local / cursor cloud）。
    pub planner: Arc<dyn laji_core::PlannerClient>,
    /// Memory V2 store（通常与 `store` 同一 SqliteStore）。
    pub memory: Arc<dyn laji_core::MemoryStore>,
    /// Memory V3 策略（recall / extract / consolidate）。
    pub memory_policy: laji_memory::MemoryPolicy,
    /// 插件扩展注册表。
    pub extensions: Arc<laji_extensions::ExtensionRegistry>,
    /// 上下文三闸（推 / 拉 / 清）。见 [`crate::context_gates`]。
    ///
    /// **这三条通道之外，不得再往上下文里直接塞持久状态**——旧路径（把全文拼进
    /// 提示词再按字节切）已在 2026-10-05 造成过 Run 假死。
    pub gates: Arc<laji_core::GateRegistry>,
    /// Loop 后端 + Tool provider 注册表。
    pub harness: Arc<crate::harness::HarnessRegistry>,
    /// `config.toml [tools]`：Universal tier 开关（web / lints）。
    pub tools_config: ToolsSection,
    /// `config.toml [hints]`：行为提示档位（todo 等）。裁决见 [`laji_core::HintDecisions`]。
    pub hints_config: laji_core::HintsSection,
    /// Sub-agent spawn graph（通常与 store 同一 SqliteStore）。
    pub agent_graph: Arc<dyn AgentGraphStore>,
    /// Async sub-agent 完成投递队列。
    pub subagent_pending: crate::subagent::SubagentPendingRegistry,
    /// 父 Run steer 注入子 Run 的队列。
    pub subagent_steer: crate::subagent::SubagentSteerRegistry,
    /// 意图路由（插件可替换默认 [`DefaultIntentRouter`]）。
    pub intent_router: Arc<dyn IntentRouterPort>,
    /// 用户问题 refine（插件可替换默认 [`DefaultQueryRefiner`]）。
    pub query_refiner: Arc<dyn QueryRefinerPort>,
    pub system_prompt_composer: Arc<dyn SystemPromptComposerPort>,
    pub sandbox_port: Arc<dyn SandboxPort>,
}
