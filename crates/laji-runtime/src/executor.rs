//! Run 编排入口：创建 Run 记录并 spawn 后台 Loop 任务；daemon 重启后的自愈。
//!
//! [`spawn_run`] 是唯一创建 Run 的地方：`RunExecutor::start_run`（客户端 CreateRun）、
//! 子 agent spawner（`subagent` 模块）与 Plan 批准后的续接 Run（`loop` 模块）都经它，
//! 保证记录、取消登记、事件写入器与失败路径一致。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};

use tokio::sync::RwLock;

use futures::future::BoxFuture;
use futures::FutureExt;
use laji_context::{ContextBudget, ContextHints};
use laji_core::{
    AgentError, AgentGraphStore, AgentResult, ApprovalMode, CapabilitiesSection, ChatMessage,
    CheckpointStore, ExpertSelection, GovernanceEngine, HarnessRunPatch, IntentRouterPort,
    MemoryStore, ModelClient, ModelConfig, ModelRouter, ResolvedPreset, RunBudget, RunKind,
    RunRecord, RunStatus, RuntimeSection, SandboxPolicy, SandboxPort, SessionStore, SubagentKind,
    SwappableGovernance, SystemPromptComposerPort, Tool, ToolSurface, ToolsSection,
};
use laji_edit::{RestoreReport, RestoreStatus};
use laji_extensions::ExtensionRegistry;
use laji_intent::{DefaultIntentRouter, DefaultQueryRefiner, QueryRefinerPort};
use laji_memory::MemoryPolicy;
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{CheckpointRestored, RunStatus as ProtoRunStatus};
use laji_tools::ToolRegistry;
use tracing::{error, info, warn};
use uuid::Uuid;

use crate::audit::AuditLog;
use crate::checkpoint::restore_for_terminal_run;
use crate::control::RunControlPlane;
use crate::events::EventSubscriberRegistry;
use crate::events::{CancelRegistry, EventBus, RunEventWriter, ToolCancelRegistry};
use crate::harness::HarnessRegistry;
use crate::hooks::HookRunner;
use crate::preset::approval_mode_with_preset;
use crate::r#loop::{execute_run, RunDeps, RunRequest};
use crate::read_content_cache::ReadContentCache;
use crate::session_tool_cache::{resolve_session_root, SessionToolCache};

/// 按工作区根目录产出「叠加了 `<workspace>/.laji/config.toml` 收紧」的治理链。
///
/// 返回 `None` = 该工作区没有可用收紧配置，沿用全局链。库侧只能收紧，所以这里
/// 产出的链永远不会比全局链更宽松。工厂住在上层（宿主）是为了让它能挂上审计旁路。
pub type WorkspaceGovernanceFactory =
    dyn Fn(&Path) -> Option<Arc<dyn GovernanceEngine>> + Send + Sync;

/// 共享依赖容器；由 daemon 在启动时构造单例。
pub struct RunExecutor {
    pub store: Arc<dyn SessionStore>,
    pub model: Arc<dyn ModelClient>,
    pub tools: ToolRegistry,
    /// 治理链；包一层 `SwappableGovernance` 以支持 `[permissions]` 热重载。
    pub governance: Arc<SwappableGovernance>,
    /// 工作区级治理覆盖（仓库自带的 `.laji/config.toml`，只收紧不放宽）。
    ///
    /// 用 `RwLock` 是为了让 `ReloadLocalConfig` 把它连同全局链一起换新：
    /// 否则改完全局配置后，带工作区配置的 Run 会继续用旧的全局基线。
    pub workspace_governance: std::sync::RwLock<Option<Arc<WorkspaceGovernanceFactory>>>,
    pub capabilities: CapabilitiesSection,
    pub bus: EventBus,
    /// Cancel / Approve 统一控制面。
    pub control: RunControlPlane,
    /// 工具级中断（`CancelTool`）：停止单条命令或转后台，Run 不受影响。
    pub tool_cancel: Arc<ToolCancelRegistry>,
    /// 插件生命周期 Hook（manifest `contributions.hooks`）。
    pub hooks: Arc<HookRunner>,
    /// RunEvent 只读订阅 fan-out。
    pub event_subscribers: Arc<EventSubscriberRegistry>,
    pub audit: Option<AuditLog>,
    pub context_budget: ContextBudget,
    /// 文件快照存储；daemon 用同一个 `SqliteStore` 实例同时充当 `SessionStore` 与本字段。
    pub checkpoints: Arc<dyn CheckpointStore>,
    /// 索引接线与对话压缩；`ContextEngine::default()` = 无索引、默认压缩阈值。
    pub context: crate::context_engine::ContextEngine,
    /// `config.toml [runtime]`：并行只读工具数、子 agent 深度与预算。
    ///
    /// 放在 `RwLock` 里是为了让设置页（`UpdateConfig`）改完能**热生效**：`deps()` 每次建 Run
    /// 取一份快照，已在跑的 Run 不受影响。
    pub runtime: std::sync::RwLock<RuntimeSection>,
    /// @deprecated 计划即终点：Plan Run 交付计划后就结束，续接 Run 由客户端发起，
    /// 引擎不再用它改 `approval_mode`。保留字段只为兼容既有配置解析。
    pub plan_continuation_mode: ApprovalMode,
    /// `config.toml [model]` 解析出的路由表：回退链、子 agent / 摘要模型、价格。
    /// `ModelRouter::default()` = 单一 `default` profile、无价格（测试与 eval）。
    pub router: Arc<RwLock<ModelRouter>>,
    /// 同一会话内只读 / MCP 工具结果缓存。
    pub session_tool_cache: Arc<SessionToolCache>,
    /// L2：`read_file` 内容缓存（按 workspace 共享）。
    pub read_content_cache: Arc<ReadContentCache>,
    /// Plan 模式可插拔后端（local / cursor cloud）。
    pub planner: Arc<dyn laji_core::PlannerClient>,
    pub memory: Arc<dyn MemoryStore>,
    pub memory_policy: MemoryPolicy,
    pub extensions: Arc<ExtensionRegistry>,
    pub harness: Arc<HarnessRegistry>,
    /// `config.toml [tools]`：Universal tier 开关（web / lints）。
    pub tools_config: ToolsSection,
    /// `config.toml [hints]`：行为提示档位（todo 等）；裁决见 `HintDecisions`。
    ///
    /// 与 `tools_config` 并列而独立：`[tools]` 管「后端能不能用」，`[hints]` 管
    /// 「要不要主动提示模型做某类行为」。todo 属于后者，关掉要同时撤工具与提示词段。
    ///
    /// 与 `runtime` 一样放在 `RwLock` 里：设置页改完档位要**热生效**，`deps()` 每次建 Run
    /// 取一份快照，已在跑的 Run 沿用它自己那份裁决。
    #[doc(hidden)]
    pub hints_config: std::sync::RwLock<laji_core::HintsSection>,
    pub agent_graph: Arc<dyn AgentGraphStore>,
    pub subagent_pending: crate::subagent::SubagentPendingRegistry,
    pub subagent_steer: crate::subagent::SubagentSteerRegistry,
    /// 自定义意图路由器；`None` = [`DefaultIntentRouter`]。
    pub intent_router: Option<Arc<dyn IntentRouterPort>>,
    /// 自定义 query refine；`None` = [`DefaultQueryRefiner`]。
    pub query_refiner: Option<Arc<dyn QueryRefinerPort>>,
    /// Static system Composer（内置 + 插件 prompt_sections）。
    pub system_prompt_composer: Arc<dyn SystemPromptComposerPort>,
    pub sandbox_port: Arc<dyn SandboxPort>,
    /// 根 Run 并发闸门（`[runtime].max_concurrent_runs`）；懒初始化，测试构造无需关心。
    pub gate: OnceLock<Arc<RunGate>>,
}

impl RunExecutor {
    /// 根 Run 并发闸门；首次访问时按当前 `[runtime].max_concurrent_runs` 初始化。
    pub fn gate(&self) -> &Arc<RunGate> {
        self.gate
            .get_or_init(|| Arc::new(RunGate::new(self.rt().max_concurrent_runs)))
    }
}

/// `start_run` 的参数；比长参数列表更容易随协议演进。
pub struct StartRunParams {
    pub workspace_root: PathBuf,
    pub user_prompt: String,
    pub hints: ContextHints,
    pub budget: RunBudget,
    pub model: ModelConfig,
    pub approval_mode: ApprovalMode,
    pub sandbox_policy: SandboxPolicy,
    /// Composer「记忆」档位；可经 `SetRunPolicy` 热切。
    pub memory_policy: laji_core::MemoryMode,
    pub parent_run_id: Option<String>,
    /// 分叉来源：历史取自该 Run，但本 Run 自己就是会话根（`parent_run_id` 留空）。
    pub fork_from_run_id: Option<String>,
    /// `[[capabilities.presets]].name`；空 = default_preset 或无 preset。
    pub preset: Option<String>,
    /// 非空 = 仅暴露所列 MCP server 工具；空 = Agent 从全部 MCP 选用。
    pub mcp_servers: Vec<String>,
    /// protobuf `RunMode`；默认 1 = AGENT。
    pub run_mode: i32,
    /// 工具面；`Unspecified` = 智能（intent 路由）。
    pub tool_surface: ToolSurface,
    /// 客户端显式指定工具面（非 0/AUTO）。
    pub tool_surface_explicit: bool,
    /// CreateRun `expert` 字段（空 = registry；`none` = 禁用；否则 id）。
    pub expert: String,
    /// `CreateRunRequest.start_held = true` 时强制入队（UI 排队语义），直到
    /// [`RunExecutor::start_queued_run`] 或槽位释放。
    pub start_held: bool,
    /// true = 无名额时不入队、不落 Run 记录，直接失败（客户端本地排队语义）。
    /// `start_held` 为 true 时无效。
    pub reject_when_no_slot: bool,
    /// 桌面定时任务 id；非空 = 无人值守 job。
    pub schedule_job_id: Option<String>,
    /// 只给这一轮 Run 的 MCP 工具（宠物连接器，来自 `<workspace>/.laji/pet-mcp.json`）。
    /// 只并进本 Run 的工具快照，**不进全局 `ToolRegistry`**，agent 面的工具表不受影响。
    pub extra_tools: Vec<Arc<dyn Tool>>,
}

/// 根 Run 并发闸门里的排队项。
struct QueuedRun {
    run_id: String,
    spec: SpawnSpec,
    /// UI 排队语义（`start_held`）：只在「运行中的根 Run 全部结束」时放行，
    /// 而不是名额一空就放行。纯粹因并发上限入队的项为 false。
    ui_held: bool,
}

/// 根 Run 并发闸门：`active` 计数 + daemon 内 FIFO 队列。
///
/// 设计要点：
/// - 只治理**根 Run**：子 agent（Subagent kind）不占名额、不入队——父 Run
///   `wait_subagent` 等的是孩子，若孩子排队会造成父子互相等待的死锁。
/// - `max == 0` = 不限制（回退旧行为），此时不会有人入队。
/// - 放行是**事件驱动**的：Run 终态在 `spawn_run` 的后台任务里直接
///   `release_and_drain`，无轮询；手动 `start_queued_run` 复用同一 spawn 路径。
/// - 续接/计划类内部再 spawn 的 Run 不经本闸门（调用方不传 gate），无重复计数。
pub struct RunGate {
    max: usize,
    active: AtomicUsize,
    queue: Mutex<Vec<QueuedRun>>,
}

impl RunGate {
    fn new(max: u32) -> Self {
        Self {
            max: max as usize,
            active: AtomicUsize::new(0),
            queue: Mutex::new(Vec::new()),
        }
    }

    fn has_slot(&self) -> bool {
        self.max == 0 || self.active.load(Ordering::SeqCst) < self.max
    }

    /// Run 到达终态：释放名额并按 FIFO 放行排队 Run，直到名额再次占满或队列清空。
    fn release_and_drain(self: &Arc<Self>, deps: &RunDeps) {
        self.active.fetch_sub(1, Ordering::SeqCst);
        self.drain(deps);
    }

    /// 按 FIFO 放行排队 Run，直到名额占满或队列清空。
    ///
    /// 队首是 UI 排队项（`ui_held`）时例外：只要还有别的根 Run 在跑就不放行 —— 用户
    /// 定义的批次边界是「运行中的任务全部结束」，不是「出现空闲名额」。
    fn drain(self: &Arc<Self>, deps: &RunDeps) {
        loop {
            if !self.has_slot() {
                return;
            }
            if self.active.load(Ordering::SeqCst) > 0 {
                let head_is_ui_held = self
                    .queue
                    .lock()
                    .unwrap()
                    .first()
                    .map(|queued| queued.ui_held)
                    .unwrap_or(false);
                if head_is_ui_held {
                    return;
                }
            }
            let next = {
                let mut q = self.queue.lock().unwrap();
                if q.is_empty() {
                    return;
                }
                q.remove(0)
            };
            self.active.fetch_add(1, Ordering::SeqCst);
            let deps = deps.clone();
            let gate = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(e) = spawn_run_impl(
                    &deps,
                    next.run_id.clone(),
                    next.spec,
                    false,
                    Some(gate.clone()),
                )
                .await
                {
                    warn!(run_id = %next.run_id, error = %e, "queued run failed to start");
                    gate.active.fetch_sub(1, Ordering::SeqCst);
                    let _ = deps
                        .store
                        .update_run_status(&next.run_id, RunStatus::Failed);
                }
            });
        }
    }

    fn queued_len(&self) -> usize {
        self.queue.lock().unwrap().len()
    }
}

/// [`spawn_run`] 的完整输入：调用方已做全部校验（父 Run 状态、workspace 一致性、预算派生）。
pub(crate) struct SpawnSpec {
    pub workspace: PathBuf,
    pub user_prompt: String,
    pub hints: ContextHints,
    pub budget: RunBudget,
    pub model: ModelConfig,
    pub approval_mode: ApprovalMode,
    pub sandbox_policy: SandboxPolicy,
    /// Composer「记忆」档位（读 / 写两个方向）。
    pub memory_policy: laji_core::MemoryMode,
    pub parent_run_id: Option<String>,
    /// 分叉来源：只影响持久化与溯源展示，历史已经在 `history` 里算好。
    pub fork_from_run_id: Option<String>,
    /// 注入 Loop 的历史（含旧 system，Loop 会替换）；子 agent 为空。
    pub history: Vec<ChatMessage>,
    pub verify_interrupted_tools: bool,
    pub kind: RunKind,
    /// 子 agent 嵌套深度：根 Run 0；达到 `[runtime].max_subagent_depth` 的 Run 看不到 `spawn_subagent`。
    pub depth: u32,
    pub subagent_kind: Option<SubagentKind>,
    pub preset_name: Option<String>,
    pub preset: Option<ResolvedPreset>,
    pub mcp_servers: Vec<String>,
    /// protobuf `RunMode`；默认 1 = AGENT。
    pub run_mode: i32,
    /// 工具面；子 agent / Plan 续接应为 Code。
    pub tool_surface: ToolSurface,
    /// 子 agent / Plan 续接恒为显式 Code。
    pub tool_surface_explicit: bool,
    /// docker remote / `sandbox=docker_exec` 时 `run_terminal` 使用的容器名。
    pub sandbox_docker: Option<String>,
    /// Per-run expert persona selection.
    pub expert: laji_core::ExpertSelection,
    /// 专家能力面（tools/MCP/skills）；见 `expert_apply`。
    pub expert_caps: Option<laji_expert::ResolvedExpertCapabilities>,
    pub harness_patch: Option<HarnessRunPatch>,
    /// 桌面定时任务 id；非空 = 无人值守 job。
    pub schedule_job_id: Option<String>,
    /// 只并进本 Run 快照的 MCP 工具（workspace 连接器）；子 agent 不继承。
    pub extra_tools: Vec<Arc<dyn Tool>>,
}

impl RunExecutor {
    /// 兼容测试与旧调用点；新代码请用 [`Self::control`]。
    pub fn cancel(&self) -> &CancelRegistry {
        &self.control.cancel
    }

    pub fn approvals(&self) -> &crate::control::ApprovalRegistry {
        &self.control.approvals
    }

    /// 当前 `[runtime]` 快照（`UpdateConfig` 热替换后，下一次建 Run 用的就是新值）。
    pub fn rt(&self) -> RuntimeSection {
        self.runtime
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 用最新 `[runtime]` 替换槽位（`UpdateConfig` / `ReloadLocalConfig` 调）。下一次建 Run 生效。
    pub fn set_runtime(&self, next: RuntimeSection) {
        *self.runtime.write().unwrap_or_else(|e| e.into_inner()) = next;
    }

    /// 当前 `[hints]` 快照。
    pub fn hints(&self) -> laji_core::HintsSection {
        self.hints_config
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 用最新 `[hints]` 替换槽位。与 `set_runtime` 同路：下一次建 Run 生效，
    /// 所以改档位不必重启 daemon。
    pub fn set_hints(&self, next: laji_core::HintsSection) {
        *self.hints_config.write().unwrap_or_else(|e| e.into_inner()) = next;
    }

    pub(crate) fn deps_for(&self, workspace: &Path) -> RunDeps {
        // 工作区自带配置只能收紧，所以命中时用专用的链，否则沿用全局链。
        let governance: Arc<dyn GovernanceEngine> = self
            .workspace_governance
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(|f| f(workspace))
            .unwrap_or_else(|| self.governance.clone());
        // 三闸装配：拉（`read_cleared_result`）+ 清（超长 tool_result 可恢复淘汰）。
        // 装配在此处而非 daemon：闸的默认实现住在 runtime，构造只需 Arc；
        // 放 daemon 会让 `laji-extensions` 反向依赖 runtime 而成环。
        //
        // 被清原文的取回通道收成窄接口（`ClearedResultSource`）而非整个 `SessionStore`：
        // 装配方不必知道存储后端是什么，测试也不必 mock 一整个存储。
        let gates_cfg = self.context.gate_config.clone();
        let cleared_source: Arc<dyn crate::context_gates::ClearedResultSource> = Arc::new(
            crate::context_gates::SessionStoreSource::new(self.store.clone()),
        );
        let gates = Arc::new(crate::context_gates::build_default_registry(
            cleared_source.clone(),
            self.context.compaction.prune_tool_result_chars,
            &gates_cfg,
        ));
        let mut context = self.context.clone();
        context.gates = gates.clone();

        // 拉闸工具表。注册在这里而不是 Harness：Harness 装配的表拿不到闸门配置，
        // 那里的硬注册会让 `[context.gates].pull_* = false` 失效（工具仍出现在 schema 里）。
        //
        // 必须用 `snapshot()` 拿独立副本：`Clone` 是共享 `Arc<RwLock<Vec>>` 的浅克隆，
        // 直接 clone 再 register 会往全局表里重复 push，且污染后续 Run。
        //
        // 前置条件：**拉闸工具属于 builtin 族**。调用方若整体移除了 builtin 命名空间
        // （`ToolRegistry::replace_namespace("builtin:", vec![])`，只读用例与评测会用），
        // 这里必须一并尊重——否则「清空 builtin」会被本函数偷偷加回来，
        // 让「无工具」场景退化成「有工具」，被测的轮次与 token 全部失真。
        let mut tools = self.tools.snapshot();
        let builtin_family_present = tools
            .definitions()
            .iter()
            .any(|d| d.name.starts_with("builtin:"));
        if builtin_family_present {
            if gates_cfg.pull_cleared_result {
                tools.register(Arc::new(
                    crate::context_gates::cleared_result_pull::ReadClearedResultTool::new(
                        cleared_source,
                    ),
                ));
            }
        }

        RunDeps {
            store: self.store.clone(),
            model_client: self.model.clone(),
            tools,
            governance,
            capabilities: self.capabilities.clone(),
            bus: self.bus.clone(),
            control: self.control.clone(),
            tool_cancel: self.tool_cancel.clone(),
            hooks: self.hooks.clone(),
            event_subscribers: self.event_subscribers.clone(),
            context_budget: self.context_budget,
            checkpoints: self.checkpoints.clone(),
            context,
            audit: self.audit.clone(),
            runtime: self.rt().clone(),
            plan_continuation_mode: self.plan_continuation_mode,
            router: self.router.clone(),
            session_tool_cache: self.session_tool_cache.clone(),
            read_content_cache: self.read_content_cache.clone(),
            planner: self.planner.clone(),
            memory: self.memory.clone(),
            memory_policy: self.memory_policy.clone(),
            extensions: self.extensions.clone(),
            gates,
            harness: self.harness.clone(),
            tools_config: self.tools_config.clone(),
            hints_config: self.hints(),
            agent_graph: self.agent_graph.clone(),
            subagent_pending: self.subagent_pending.clone(),
            subagent_steer: self.subagent_steer.clone(),
            intent_router: self
                .intent_router
                .clone()
                .unwrap_or_else(|| Arc::new(DefaultIntentRouter)),
            query_refiner: self
                .query_refiner
                .clone()
                .unwrap_or_else(|| Arc::new(DefaultQueryRefiner)),
            system_prompt_composer: self.system_prompt_composer.clone(),
            sandbox_port: self.sandbox_port.clone(),
        }
    }

    /// 持久化 Run 并异步执行；立即返回 `run_id` 供 StreamRun 订阅。
    ///
    /// `parent_run_id` 非空时须存在且与本次同 workspace。父 Run 已终结则加载其消息作为续聊历史；
    /// 仍在执行中则仅挂会话树（并行 multitask 分支），历史为空。
    ///
    /// `fork_from_run_id` 走同一条历史加载路径，但**不**挂树：叉出来的 Run 是会话根。
    pub async fn start_run(&self, p: StartRunParams) -> AgentResult<String> {
        let history_source = p.parent_run_id.clone().or_else(|| p.fork_from_run_id.clone());
        let mut verify_interrupted_tools = false;
        let history = match &history_source {
            Some(pid) => {
                let parent = self.store.get_run(pid)?;
                // 历史消息里的路径、工具输出都相对于父 Run 的 workspace；跨 workspace 续聊
                // 会把另一仓库的内容注入上下文，既误导模型也越过工作区隔离边界。
                //
                // 唯一的例外：fork 到**同一仓库的另一个 worktree**。文件树同源，历史里的
                // 相对路径全部成立，这也正是「从此处开分支」要的效果。
                let forked_into_worktree = p.parent_run_id.is_none()
                    && p.fork_from_run_id.is_some()
                    && same_git_repo(&parent.workspace_root, &p.workspace_root);
                if parent.workspace_root != p.workspace_root && !forked_into_worktree {
                    return Err(AgentError::InvalidWorkspace(format!(
                        "history source run {pid} belongs to workspace {}, not {}",
                        parent.workspace_root.display(),
                        p.workspace_root.display()
                    )));
                }
                if parent.status.is_terminal() {
                    let mut history = self.store.load_messages(pid)?;
                    if parent.status == RunStatus::Failed {
                        crate::run_continue::reconcile_interrupted_tool_batch(
                            self.store.as_ref(), pid, &mut history,
                        )?;
                        verify_interrupted_tools = crate::run_continue::needs_tool_verification(&history);
                    }
                    // Forks and recovery don't reuse a parent's injected context. A normal
                    // continuation can compare it to the context resolved for the new request.
                    let keep_context_candidate = parent.status == RunStatus::Completed
                        && p.fork_from_run_id.is_none()
                        && parent.approval_mode == p.approval_mode
                        && parent.sandbox_policy == p.sandbox_policy;
                    crate::compaction::prepare_history(
                        &self.context.compaction,
                        &mut history,
                        keep_context_candidate,
                    );
                    history
                } else {
                    Vec::new()
                }
            }
            None => Vec::new(),
        };

        let run_id = Uuid::new_v4().to_string();
        let expert = if verify_interrupted_tools {
            ExpertSelection::Disabled
        } else {
            ExpertSelection::from_field(&p.expert)
        };
        let mut preset_name = p.preset.filter(|s| !verify_interrupted_tools && !s.trim().is_empty());
        let mut model = p.model;
        let expert_caps = crate::expert_apply::load_expert_capabilities(&expert, &p.mcp_servers)?;
        if let Some(ref caps) = expert_caps {
            crate::expert_apply::merge_expert_model_preset(caps, &mut model, &mut preset_name);
        }
        let (resolved, harness_patch) = if verify_interrupted_tools {
            (None, None)
        } else {
            let preset = self.harness.resolve_run_preset(preset_name.as_deref())?;
            (preset.capability, preset.harness_patch)
        };
        let mut tool_surface = p.tool_surface;
        if let Some(ref patch) = harness_patch {
            if let Some(ts) = patch.tool_surface {
                if !p.tool_surface_explicit {
                    tool_surface = ts;
                }
            }
        }
        let (approval_mode, sandbox_policy, memory_policy) = if verify_interrupted_tools {
            tool_surface = ToolSurface::Code;
            (ApprovalMode::ReadOnly, SandboxPolicy::ReadOnly, laji_core::MemoryMode::Off)
        } else {
            (approval_mode_with_preset(p.approval_mode, resolved.as_ref())?, p.sandbox_policy, p.memory_policy)
        };
        if let Some(ref preset) = resolved {
            if let Some(ref profile) = preset.model_profile {
                model = self
                    .router
                    .read()
                    .await
                    .profile(profile)
                    .cloned()
                    .ok_or_else(|| {
                        AgentError::Other(format!(
                            "preset model_profile {profile:?} is not a configured [[model.profiles]] name"
                        ))
                    })?;
            }
        }
        let spec = SpawnSpec {
            workspace: p.workspace_root,
            user_prompt: p.user_prompt,
            hints: p.hints,
            budget: p.budget,
            model,
            approval_mode,
            sandbox_policy,
            memory_policy,
            parent_run_id: p.parent_run_id,
            fork_from_run_id: p.fork_from_run_id,
            history,
            verify_interrupted_tools,
            kind: RunKind::Root,
            depth: 0,
            subagent_kind: None,
            preset_name,
            preset: resolved,
            mcp_servers: expert_caps
                .as_ref()
                .map(|c| c.mcp_servers.clone())
                .unwrap_or_else(|| p.mcp_servers.clone()),
            run_mode: if p.run_mode == 0 { 1 } else { p.run_mode },
            tool_surface,
            tool_surface_explicit: p.tool_surface_explicit || verify_interrupted_tools,
            sandbox_docker: None,
            expert,
            expert_caps,
            harness_patch,
            schedule_job_id: p.schedule_job_id.clone(),
            extra_tools: p.extra_tools.clone(),
        };

        // 根 Run 并发闸门：`start_held` 强制入队（UI 排队语义）；达到
        // `[runtime].max_concurrent_runs` 上限自动入队，任一 Run 终态自动放行。
        //
        // `reject_when_no_slot`（客户端本地排队语义）：名额已满时既不执行也不入队，
        // 直接失败返回，由调用方自己保留这条消息 —— daemon 库里因此不会留下一条
        // 从未执行的空壳 Run。判定必须早于 `hold_run`，那一步会落库。
        if !p.start_held && p.reject_when_no_slot && !self.gate().has_slot() {
            return Err(AgentError::Other(format!(
                "concurrency limit reached ({}): no slot and reject_when_no_slot",
                self.gate().max
            )));
        }
        if p.start_held || !self.gate().has_slot() {
            let deps = self.deps_for(&spec.workspace);
            hold_run(&deps, &run_id, &spec).await?;
            self.gate().queue.lock().unwrap().push(QueuedRun {
                run_id: run_id.clone(),
                spec,
                ui_held: p.start_held,
            });
            return Ok(run_id);
        }
        self.gate().active.fetch_add(1, Ordering::SeqCst);
        let deps = self.deps_for(&spec.workspace);
        if let Err(e) = spawn_run_impl(
            &deps,
            run_id.clone(),
            spec,
            true,
            Some(Arc::clone(self.gate())),
        )
        .await
        {
            self.gate().active.fetch_sub(1, Ordering::SeqCst);
            return Err(e);
        }
        Ok(run_id)
    }

    /// 手动启动排队中的 Run（UI「开始」按钮）。已在跑/不存在 → `Ok(false)`；
    /// 并发名额已满 → 入参原样保留在队首并返回 `Ok(false)`（错误串见 host 层映射）。
    pub async fn start_queued_run(&self, run_id: &str) -> AgentResult<bool> {
        let queued = {
            let mut q = self.gate().queue.lock().unwrap();
            match q.iter().position(|r| r.run_id == run_id) {
                Some(i) => Some(q.remove(i)),
                None => None,
            }
        };
        let Some(queued) = queued else {
            return Ok(false);
        };
        if !self.gate().has_slot() {
            self.gate().queue.lock().unwrap().insert(0, queued);
            return Err(AgentError::Other(format!(
                "concurrency limit reached ({}) queued run {run_id}; wait for a slot",
                self.gate().max
            )));
        }
        self.gate().active.fetch_add(1, Ordering::SeqCst);
        let deps = self.deps_for(&queued.spec.workspace);
        if let Err(e) = spawn_run_impl(
            &deps,
            queued.run_id.clone(),
            queued.spec,
            false,
            Some(Arc::clone(self.gate())),
        )
        .await
        {
            self.gate().active.fetch_sub(1, Ordering::SeqCst);
            return Err(e);
        }
        Ok(true)
    }

    /// 移除排队中的 Run（UI「移除」按钮）：出队并落 Cancelled 终态 + 终态事件。
    /// 不在队列中 → `Ok(false)`。
    pub async fn remove_queued_run(&self, run_id: &str) -> AgentResult<bool> {
        let queued = {
            let mut q = self.gate().queue.lock().unwrap();
            match q.iter().position(|r| r.run_id == run_id) {
                Some(i) => Some(q.remove(i)),
                None => None,
            }
        };
        let Some(queued) = queued else {
            return Ok(false);
        };
        self.store
            .update_run_status(&queued.run_id, RunStatus::Cancelled)?;
        self.sync_child_edge_terminal(&queued.run_id, RunStatus::Cancelled);
        let mut writer = RunEventWriter::open(
            &queued.run_id,
            self.store.clone(),
            self.bus.clone(),
            self.audit.clone(),
            self.rt().stream_limits(),
        )?;
        writer.status(ProtoRunStatus::Cancelled).await?;
        Ok(true)
    }

    /// 改掉排队中的 Run 的提示词（UI 排队行编辑）：只动队列项与已落库记录，
    /// 不改状态、不发事件，真正执行时用的是新提示词。不在队列（已开跑/已移除）
    /// 或提示词为空 → `Ok(false)`。
    pub fn update_queued_run(&self, run_id: &str, prompt: &str) -> AgentResult<bool> {
        let prompt = prompt.trim();
        if prompt.is_empty() {
            return Ok(false);
        }
        let mut queue = self.gate().queue.lock().unwrap();
        let Some(queued) = queue.iter_mut().find(|queued| queued.run_id == run_id) else {
            return Ok(false);
        };
        queued.spec.user_prompt = prompt.to_string();
        self.store.update_run_prompt(run_id, prompt)?;
        Ok(true)
    }

    /// 排队 Run 数（诊断/测试用）。
    pub fn queued_run_count(&self) -> usize {
        self.gate().queued_len()
    }

    /// 排队中的 Run id（`start_held` 或并发闸门入队）。这些 Run 还没开始执行，
    /// 库里只有一条空壳记录，不应出现在 `ListRuns` 的结果里。
    pub fn queued_run_ids(&self) -> Vec<String> {
        self.gate()
            .queue
            .lock()
            .unwrap()
            .iter()
            .map(|queued| queued.run_id.clone())
            .collect()
    }

    /// Run 已不在 [`CancelRegistry`]（例如 daemon 重启后残留）：落库 Cancelled 并补终态事件，
    /// 供无活跃 `StreamRun` 的客户端与历史回放对齐。
    /// 子 Run 进入终态时回写 spawn 边（非子 Run 时是 no-op）。
    /// 缺这一步时 UI 的子任务卡片会永久停在「运行中」（实测：run 已 CANCELLED 而边仍 running）。
    fn sync_child_edge_terminal(&self, run_id: &str, status: RunStatus) {
        if let Err(e) = self.agent_graph.update_status(
            run_id,
            laji_core::SubagentJobStatus::from_run_status(status),
            Some(now_ms()),
        ) {
            warn!(run_id, error = %e, "failed to sync spawn edge terminal status");
        }
    }

    pub async fn cancel_orphan_run(&self, run_id: &str) -> AgentResult<()> {
        self.store.update_run_status(run_id, RunStatus::Cancelled)?;
        self.sync_child_edge_terminal(run_id, RunStatus::Cancelled);
        let mut writer = RunEventWriter::open(
            run_id,
            self.store.clone(),
            self.bus.clone(),
            self.audit.clone(),
            self.rt().stream_limits(),
        )?;
        writer.status(ProtoRunStatus::Cancelled).await?;
        Ok(())
    }

    /// Complete the recoverable history before closing the old stream. Continue Working
    /// creates a new turn with the current client's model and permissions.
    pub async fn recover_interrupted(&self) -> AgentResult<usize> {
        let stale = self.store.list_unfinished_runs()?;
        let mut count = 0;
        for run in stale {
            let repaired = (|| -> AgentResult<(Option<Vec<ChatMessage>>, bool)> {
                let mut messages = self.store.load_messages(&run.run_id)?;
                let changed = crate::run_continue::reconcile_interrupted_tool_batch(
                    self.store.as_ref(), &run.run_id, &mut messages,
                )?;
                let outcome_unknown = crate::run_continue::needs_tool_verification(&messages);
                Ok((changed.then_some(messages), outcome_unknown))
            })();
            let (messages, outcome_unknown) = match repaired {
                Ok(result) => result,
                Err(error) => {
                    warn!(run_id = %run.run_id, %error, "could not reconcile interrupted tools");
                    (None, true)
                }
            };
            let mut writer = RunEventWriter::open(
                &run.run_id,
                self.store.clone(),
                self.bus.clone(),
                self.audit.clone(),
                self.rt().stream_limits(),
            )?;
            let message = if outcome_unknown {
                "daemon exited while this run was in progress. Continue Working will first check the interrupted tool in read-only mode."
            } else {
                "daemon exited while this run was in progress"
            };
            if writer.close_interrupted(messages.as_deref(), message).await? {
                warn!(run_id = %run.run_id, status = ?run.status, "recovered interrupted run");
                count += 1;
            }
        }
        if count != 0 {
            info!(count, "recovered interrupted runs");
        }
        Ok(count)
    }

    /// 假死看门狗，两层：
    ///
    /// 1. **独立 OS 线程**（[`crate::watchdog`]）：只看内存心跳 + 阶段预算，不参与 tokio
    ///    调度，因此 worker 被同步阻塞钉死时依然能开枪。判定经 channel 交给下面的消费任务
    ///    执行终态收尾。这是 2026-10-04 事故（Run 零事件静默挂死、看门狗不响）的设计级修复。
    /// 2. **async DB 巡检**（本函数后半）：每分钟扫库，兜住「任务 panic / 进程级状态丢失」
    ///    这类内存表里看不到的形态；阈值 `[runtime].run_stall_timeout_secs`，0 = 关闭。
    pub fn spawn_stall_watchdog(&self) {
        let threshold_secs = self.rt().run_stall_timeout_secs;

        // 第 1 层：独立线程 + 判决消费。
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<crate::watchdog::StallVerdict>();
        crate::watchdog::spawn(self.rt().clone(), tx);
        {
            let store = self.store.clone();
            let bus = self.bus.clone();
            let audit = self.audit.clone();
            let control = self.control.clone();
            let agent_graph = self.agent_graph.clone();
            let stream_limits = self.rt().stream_limits();
            tokio::spawn(async move {
                while let Some(verdict) = rx.recv().await {
                    if let Err(e) = fail_stalled_run(
                        store.clone(),
                        &bus,
                        &audit,
                        &control,
                        &*agent_graph,
                        stream_limits.clone(),
                        &verdict.run_id,
                        verdict.reason(),
                    )
                    .await
                    {
                        warn!(run_id = %verdict.run_id, error = %e, "failed to finalize stalled run");
                    }
                }
            });
        }

        // 第 2 层：DB 巡检（兜底）。
        if threshold_secs == 0 {
            return;
        }
        let store = self.store.clone();
        let bus = self.bus.clone();
        let audit = self.audit.clone();
        let control = self.control.clone();
        let agent_graph = self.agent_graph.clone();
        let stream_limits = self.rt().stream_limits();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await; // 首个 tick 立即返回，跳过避免启动瞬间误杀
            loop {
                interval.tick().await;
                if let Err(e) = stall_sweep(
                    store.clone(),
                    &bus,
                    &audit,
                    &control,
                    &*agent_graph,
                    stream_limits.clone(),
                    threshold_secs,
                )
                .await
                {
                    warn!(error = %e, "stall watchdog sweep failed");
                }
            }
        });
    }

    /// gRPC `RestoreCheckpoint` 的编排：执行回滚（阻塞线程：同步 SQLite + 批量文件写），
    /// 然后向该 checkpoint 所属 Run 的事件流追加 `CheckpointRestored`（store + audit + bus，
    /// seq 续接）。Run 已终结，所以这是终态之后唯一允许追加的事件；客户端在历史回放时
    /// 据此显示「已恢复」。
    ///
    /// 事件写入失败不回滚文件（文件已经改回），只在返回的错误里说明：调用方能看到
    /// 报告已生效但记录缺失，而不是误以为回滚没发生。
    pub async fn restore_checkpoint(&self, checkpoint_id: &str) -> AgentResult<RestoreReport> {
        let store = self.store.clone();
        let checkpoints = self.checkpoints.clone();
        let id = checkpoint_id.to_string();
        let report = tokio::task::spawn_blocking(move || {
            restore_for_terminal_run(store.as_ref(), checkpoints.as_ref(), &id)
        })
        .await
        .map_err(|e| AgentError::Other(format!("restore task panicked: {e}")))??;

        let run_id = self.checkpoints.get(checkpoint_id)?.run_id;
        let mut writer = RunEventWriter::open(
            &run_id,
            self.store.clone(),
            self.bus.clone(),
            self.audit.clone(),
            self.rt().stream_limits(),
        )?;
        let count = |s: RestoreStatus| report.files.iter().filter(|f| f.status == s).count() as u32;
        writer
            .emit(Payload::CheckpointRestored(CheckpointRestored {
                checkpoint_id: checkpoint_id.to_string(),
                undo_checkpoint_id: report.undo_checkpoint_id.clone(),
                restored: count(RestoreStatus::Restored),
                deleted: count(RestoreStatus::Deleted),
                skipped: count(RestoreStatus::Skipped),
                failed: count(RestoreStatus::Failed),
            }))
            .await
            .map_err(|e| {
                AgentError::Store(format!(
                    "files restored (undo checkpoint {}) but the CheckpointRestored event could not be recorded: {e}",
                    report.undo_checkpoint_id
                ))
            })?;
        Ok(report)
    }
}

/// 写入 `runs` 记录、登记取消信号并 spawn Loop 任务。`run_id` 由调用方生成：子 agent
/// spawner 需要在 Run 开始前先订阅其事件流。
///
/// 返回装箱 future 而不是 `async fn`：Loop（Plan 续接）会再次调用本函数，
/// `execute_run → spawn_run → tokio::spawn(execute_run)` 形成递归的 future 类型，
/// 只有具名的 `dyn Future + Send` 才能让编译器完成 `Send` 推断。
pub(crate) fn spawn_run(
    deps: &RunDeps,
    run_id: String,
    spec: SpawnSpec,
) -> BoxFuture<'_, AgentResult<()>> {
    Box::pin(spawn_run_impl(deps, run_id, spec, true, None))
}

/// `spawn_run` 的完整形态：`persist_record = false` 供并发闸门放行已建记录的
/// 排队 Run（避免主键冲突）；`gate` 由根 Run 调用方传入，终态时释放名额并放行队首。
fn register_workspace_mcp_tools(tools: &ToolRegistry, extra: &[Arc<dyn Tool>]) {
    if extra.is_empty() {
        return;
    }
    let mut prefixes: Vec<String> = Vec::new();
    for tool in extra {
        let Some(rest) = tool.name().strip_prefix("mcp:") else {
            continue;
        };
        let Some((server, _)) = rest.split_once(':') else {
            continue;
        };
        let prefix = format!("mcp:{server}:");
        if !prefixes.contains(&prefix) {
            prefixes.push(prefix);
        }
    }
    for prefix in prefixes {
        let group: Vec<Arc<dyn Tool>> = extra
            .iter()
            .filter(|t| t.name().starts_with(prefix.as_str()))
            .cloned()
            .collect();
        // 替换而不是追加：同名 server 在全局清单里也有一份时，宠物面用宠物家的那份。
        if let Err(e) = tools.replace_namespace(&prefix, group) {
            warn!(prefix = %prefix, error = %e, "workspace mcp: 工具组未能并入本 Run");
        }
    }
}

async fn spawn_run_impl(
    deps: &RunDeps,
    run_id: String,
    spec: SpawnSpec,
    persist_record: bool,
    gate: Option<Arc<RunGate>>,
) -> AgentResult<()> {
    let continuation_parent = spec
        .parent_run_id
        .as_deref()
        .filter(|_| crate::run_continue::is_silent_continue_prompt(&spec.user_prompt));
    let mut loop_user_prompt = match continuation_parent {
        Some(pid) => {
            let parent = deps.store.get_run(pid)?;
            crate::run_continue::silent_continuation_prompt(&parent)
        }
        _ => spec.user_prompt.clone(),
    };
    if spec.verify_interrupted_tools {
        loop_user_prompt.push_str("\n\n");
        loop_user_prompt.push_str(crate::run_continue::VERIFY_INTERRUPTED_TOOLS);
    }

    let session_root =
        resolve_session_root(deps.store.as_ref(), spec.parent_run_id.as_deref(), &run_id)?;
    if persist_record {
        let now = now_ms();
        let record = RunRecord {
            run_id: run_id.clone(),
            workspace_root: spec.workspace.clone(),
            user_prompt: spec.user_prompt.clone(),
            mode: if spec.run_mode == 0 { 1 } else { spec.run_mode },
            status: RunStatus::Created,
            created_at_ms: now,
            updated_at_ms: now,
            budget: spec.budget.clone(),
            model: spec.model.clone(),
            parent_run_id: spec.parent_run_id.clone(),
            fork_from_run_id: spec.fork_from_run_id.clone(),
            approval_mode: spec.approval_mode,
            sandbox_policy: spec.sandbox_policy,
            kind: spec.kind,
            todos: Vec::new(),
            preset: spec.preset_name.clone(),
            tool_surface: spec.tool_surface.resolve(),
            expert: spec.expert.as_stored(),
            schedule_job_id: spec.schedule_job_id.clone(),
        };
        deps.store.create_run(&record)?;
        if spec.kind == RunKind::Subagent {
            if let Some(audit) = &deps.audit {
                audit.record_diagnostic(
                    &run_id,
                    "child_execute_scheduled",
                    serde_json::json!({
                        "parent_run_id": spec.parent_run_id,
                        "depth": spec.depth,
                        "subagent_kind": spec.subagent_kind.map(|k| k.as_str()),
                    }),
                );
            }
        }
    }
    deps.control.register_on_spawn(&run_id).await;

    let deps = deps.clone();
    // 宠物连接器（`<workspace>/.laji/pet-mcp.json`）只挂到宠物面的 Run 上。换的是本 Run
    // 自己的快照（`deps()` 每次 `snapshot()` 一份），全局 `ToolRegistry` 不动，所以
    // agent 面的 Run 永远看不到这些工具，也没有“用完再摘”的时序问题。
    if spec.tool_surface.is_companion() {
        register_workspace_mcp_tools(&deps.tools, &spec.extra_tools);
    }
    let req = RunRequest {
        workspace: spec.workspace,
        user_prompt: loop_user_prompt,
        hints: spec.hints,
        budget: spec.budget,
        model: spec.model,
        approval_mode: spec.approval_mode,
        sandbox_policy: spec.sandbox_policy,
        memory_policy: spec.memory_policy,
        history: spec.history,
        is_continuation: continuation_parent.is_some(),
        verify_interrupted_tools: spec.verify_interrupted_tools,
        kind: spec.kind,
        depth: spec.depth,
        subagent_kind: spec.subagent_kind,
        session_root,
        preset: spec.preset,
        harness_patch: spec.harness_patch,
        mcp_servers: spec.mcp_servers,
        run_mode: spec.run_mode,
        tool_surface: spec.tool_surface,
        tool_surface_explicit: spec.tool_surface_explicit,
        sandbox_docker: spec.sandbox_docker,
        expert: spec.expert,
        expert_caps: spec.expert_caps,
        schedule_job_id: spec.schedule_job_id,
    };
    let audit = deps.audit.clone();

    tokio::spawn(async move {
        // 唯一的事件写入器：Loop 与失败路径共用，保证 event_seq 单调。
        let mut writer = match RunEventWriter::open_with_subscribers(
            &run_id,
            deps.store.clone(),
            deps.bus.clone(),
            audit,
            deps.runtime.stream_limits(),
            Some(deps.event_subscribers.clone()),
        ) {
            Ok(w) => w,
            Err(e) => {
                warn!(run_id = %run_id, error = %e, "cannot open event writer");
                let _ = deps.store.update_run_status(&run_id, RunStatus::Failed);
                deps.control.cleanup_run(&run_id).await;
                deps.tool_cancel.close(&run_id).await;
                deps.bus.close_run(&run_id).await;
                return;
            }
        };
        // Run 任务里的 panic **绝不能**被静默吞掉：它会把 tokio 任务直接掀掉，
        // 既不写终态也不释放闸门，Run 便永远停在 Executing——只能等 120s 后看门狗
        // 用「假死（turn_start）」误报收尾，把真实原因（如字节切片越界）彻底掩盖。
        // 这里兜住 panic，落一条能自证的终态错误（2026-10-05 现场）。
        let outcome =
            std::panic::AssertUnwindSafe(execute_run(&run_id, req, deps.clone(), &mut writer))
                .catch_unwind()
                .await;
        match outcome {
            Ok(Ok(())) => {}
            // Loop 已将状态置为 Cancelled 并关闭事件流，这里不能再覆盖为 Failed。
            Ok(Err(AgentError::Cancelled)) => {}
            Ok(Err(e)) => fail_run(&run_id, &e, &deps, &mut writer).await,
            Err(payload) => {
                let panic = panic_text(payload.as_ref());
                error!(run_id = %run_id, panic = %panic, "run task panicked; failing the run");
                fail_run(
                    &run_id,
                    &AgentError::Other(format!("run panicked: {panic}")),
                    &deps,
                    &mut writer,
                )
                .await;
            }
        }
        // Run 必达终态（Ok=Completed / Cancelled / fail_run=Failed）→ 释放并发名额，
        // 并按 FIFO 放行排队中的根 Run（见 `[runtime].max_concurrent_runs`）。
        if let Some(gate) = gate {
            gate.release_and_drain(&deps);
        }
    });
    Ok(())
}

/// 排队中的 Run：写记录 + 发 Created 状态事件，但不 spawn Loop。
/// 真正启动由 [`RunGate::release_and_drain`] 或 [`RunExecutor::start_queued_run`]
/// 经 `spawn_run_impl(persist_record=false)` 完成（跳过重复写记录）。
async fn hold_run(deps: &RunDeps, run_id: &str, spec: &SpawnSpec) -> AgentResult<()> {
    let now = now_ms();
    let record = RunRecord {
        run_id: run_id.to_string(),
        workspace_root: spec.workspace.clone(),
        user_prompt: spec.user_prompt.clone(),
        mode: if spec.run_mode == 0 { 1 } else { spec.run_mode },
        status: RunStatus::Created,
        created_at_ms: now,
        updated_at_ms: now,
        budget: spec.budget.clone(),
        model: spec.model.clone(),
        parent_run_id: spec.parent_run_id.clone(),
        fork_from_run_id: spec.fork_from_run_id.clone(),
        approval_mode: spec.approval_mode,
        sandbox_policy: spec.sandbox_policy,
        kind: spec.kind,
        todos: Vec::new(),
        preset: spec.preset_name.clone(),
        tool_surface: spec.tool_surface.resolve(),
        expert: spec.expert.as_stored(),
        schedule_job_id: spec.schedule_job_id.clone(),
    };
    deps.store.create_run(&record)?;
    let mut writer = RunEventWriter::open_with_subscribers(
        run_id,
        deps.store.clone(),
        deps.bus.clone(),
        deps.audit.clone(),
        deps.runtime.stream_limits(),
        Some(deps.event_subscribers.clone()),
    )?;
    writer.status(ProtoRunStatus::Created).await?;
    Ok(())
}

/// 从 panic payload 提取可读文本（`panic!` 的两种常见 payload 形态）。
/// 只用于把真实原因写进终态错误，避免 panic 以「假死」形态掩盖根因。
fn panic_text(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// 标记 Run 失败并向订阅者广播 `RunError`；持久化失败只记日志，不再向上传播
/// （此处已是后台任务的最外层，没有更高层可处理）。
async fn fail_run(run_id: &str, err: &AgentError, deps: &RunDeps, writer: &mut RunEventWriter) {
    warn!(run_id, error = %err, "run failed");
    if let Err(e) = deps.agent_graph.update_status(
        run_id,
        laji_core::SubagentJobStatus::from_run_status(RunStatus::Failed),
        Some(now_ms()),
    ) {
        warn!(run_id, error = %e, "failed to sync spawn edge on run failure");
    }
    if let Err(e) = deps.store.update_run_status(run_id, RunStatus::Failed) {
        warn!(run_id, error = %e, "failed to persist FAILED status");
    }
    // 先发 Error 再发终态 Status：StreamRun 在看到终态后即关闭流。
    let _ = writer.error(error_code(err), err.to_string()).await;
    let _ = writer.status(ProtoRunStatus::Failed).await;
    deps.control.cleanup_run(run_id).await;
    deps.tool_cancel.close(run_id).await;
    deps.bus.close_run(run_id).await;
}

/// 稳定的机器可读错误码；客户端据此决定重试/提示策略，勿改动已发布值。
fn error_code(err: &AgentError) -> &'static str {
    match err {
        AgentError::Model(m) if m.starts_with("no_tools:") => "no_tools",
        AgentError::Model(_) | AgentError::ModelRetryable(_) => "model_error",
        AgentError::BudgetExceeded(_) => "budget_exceeded",
        AgentError::Store(_) => "store_error",
        AgentError::PolicyDenied(_) => "policy_denied",
        AgentError::PathEscape(_) => "path_escape",
        AgentError::Tool(_) => "tool_error",
        AgentError::Cancelled => "cancelled",
        _ => "run_failed",
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 把一个假死的 Run 收敛到终态：标记 Failed → 同步 spawn 边 → 置取消标志（唤醒还在
/// `wait_child` / `wait_subagent` 的父 Run）→ 补 `error` + `status` 事件。
///
/// 两条看门狗路径（独立线程判决 / async DB 巡检）共用，保证收尾动作完全一致。
#[allow(clippy::too_many_arguments)]
async fn fail_stalled_run(
    store: Arc<dyn SessionStore>,
    bus: &EventBus,
    audit: &Option<AuditLog>,
    control: &RunControlPlane,
    agent_graph: &dyn AgentGraphStore,
    stream_limits: laji_core::stream_limits::StreamLimits,
    run_id: &str,
    reason: String,
) -> AgentResult<()> {
    store.update_run_status(run_id, RunStatus::Failed)?;
    if let Err(e) = agent_graph.update_status(
        run_id,
        laji_core::SubagentJobStatus::from_run_status(RunStatus::Failed),
        Some(now_ms()),
    ) {
        warn!(run_id, error = %e, "failed to sync spawn edge on stall");
    }
    control.cancel.cancel(run_id).await;
    let mut writer = RunEventWriter::open(
        run_id,
        store.clone(),
        bus.clone(),
        audit.clone(),
        stream_limits,
    )?;
    writer.error("run_stalled", reason).await?;
    writer.status(ProtoRunStatus::Failed).await?;
    crate::watchdog::end(run_id);
    Ok(())
}

/// 单轮假死巡检（DB 层兜底）：见 [`RunExecutor::spawn_stall_watchdog`]。
/// 返回本轮扫描发现的挂死 Run 数（仅用于日志）。
async fn stall_sweep(
    store: Arc<dyn SessionStore>,
    bus: &EventBus,
    audit: &Option<AuditLog>,
    control: &RunControlPlane,
    agent_graph: &dyn AgentGraphStore,
    stream_limits: laji_core::stream_limits::StreamLimits,
    threshold_secs: u32,
) -> AgentResult<usize> {
    let unfinished = store.list_unfinished_runs()?;
    if unfinished.is_empty() {
        return Ok(0);
    }
    let now = now_ms();
    let threshold_ms = (threshold_secs as i64).saturating_mul(1000);
    let mut stalled = 0;
    for run in unfinished {
        // AwaitingApproval 不巡检：等用户审批本来就可能很久。
        if !matches!(run.status, RunStatus::Created | RunStatus::Executing) {
            continue;
        }
        let last = store.last_event_at_ms(&run.run_id)?.max(run.created_at_ms);
        if now.saturating_sub(last) < threshold_ms {
            continue;
        }
        stalled += 1;
        warn!(
            run_id = %run.run_id,
            status = ?run.status,
            silent_secs = (now - last) / 1000,
            "stall watchdog: run produced no events; marking failed"
        );
        let stuck = laji_core::blocking::stuck_ops(1_000);
        let mut reason = format!(
            "run produced no events for {}s (stall watchdog); marked failed",
            (now - last) / 1000
        );
        if let Some(ops) = stuck {
            reason.push_str(&format!("; blocking ops: {ops}"));
        }
        fail_stalled_run(
            store.clone(),
            bus,
            audit,
            control,
            agent_graph,
            stream_limits.clone(),
            &run.run_id,
            reason,
        )
        .await?;
    }
    Ok(stalled)
}

/// 两个目录是否同属一个 git 仓库（典型情形：仓库本体与它的某个 worktree）。
///
/// 只比 `--git-common-dir`：worktree 的 `--git-dir` 各自不同，common dir 才是仓库身份。
fn same_git_repo(a: &Path, b: &Path) -> bool {
    fn common_dir(dir: &Path) -> Option<PathBuf> {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["rev-parse", "--git-common-dir"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if raw.is_empty() {
            return None;
        }
        let path = Path::new(&raw);
        let abs = if path.is_absolute() {
            path.to_path_buf()
        } else {
            dir.join(path)
        };
        std::fs::canonicalize(abs).ok()
    }
    match (common_dir(a), common_dir(b)) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}

#[cfg(test)]
mod same_git_repo_tests {
    use super::same_git_repo;
    use std::path::Path;

    fn git(cwd: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git")
            .current_dir(cwd)
            .args(["-c", "user.email=t@example.com", "-c", "user.name=test"])
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn worktree_of_one_repo_is_the_same_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        assert!(git(&repo, &["init"]));
        std::fs::write(repo.join("a.txt"), "x").unwrap();
        assert!(git(&repo, &["add", "."]));
        assert!(git(&repo, &["commit", "-m", "init"]));
        let wt = tmp.path().join("wt");
        assert!(git(
            &repo,
            &["worktree", "add", "--detach", wt.to_str().unwrap(), "HEAD"]
        ));
        assert!(same_git_repo(&repo, &wt));
    }

    #[test]
    fn plain_directories_are_not_the_same_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        assert!(!same_git_repo(&a, &b));
    }
}
