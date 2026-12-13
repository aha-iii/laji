//! 从 `config.toml` + 数据目录组装 `DaemonState`（无 bind / 无 endpoint 文件）。

use std::sync::Arc;

use laji_context::ContextBudget;
use laji_core::SwappableGovernance;
use laji_core::{
    audit_log_path, data_dir, init_memory_ops_enabled, load_config_file, mens0_db_path,
    runtime_dir, set_memory_backend_label, state_db_path, AgentConfigFile, MemoryBackend,
    MemorySection, MemoryStore, ModelRequest, ModelRouter, ReadPageLimits,
};
use laji_mcp::McpHub;
use laji_mcp::McpToolProvider;
use laji_memory::MemoryPolicy;
use laji_model::build_model_client;
use laji_planner::build_planner;
use laji_policy::ChainedGovernanceEngine;
use laji_runtime::{
    wrap_model_client_with_interaction_log, ApprovalRegistry, AuditLog, AuditLogSecuritySink,
    CancelRegistry, ContextEngine, EventBus, EventSubscriberRegistry, HarnessRegistry, HookRunner,
    ReadContentCache, RunControlPlane, RunExecutor, SecurityHookGuard, SecuritySlot,
    SessionToolCache, ToolCancelRegistry,
};
use laji_security::ledger::{Ledger, MemoryLedger};
use laji_security::protection::ProtectionRegistry;
use laji_store::SqliteStore;
use laji_tools::{missing_core_tools, BuiltinToolProvider, PluginToolProvider};
use tokio::sync::{Notify, RwLock};
use tracing::{info, warn};

use crate::memory_induction_job::{spawn_induction_scheduler, InductionJobDeps};
use crate::state::DaemonState;
use crate::sync_plan_fetch;

#[derive(Debug, thiserror::Error)]
pub enum BootError {
    #[error("{0}")]
    Msg(String),
}

impl From<String> for BootError {
    fn from(s: String) -> Self {
        BootError::Msg(s)
    }
}

impl From<&str> for BootError {
    fn from(s: &str) -> Self {
        BootError::Msg(s.to_string())
    }
}

/// Optional overrides for tests / embedded callers.
#[derive(Debug, Clone, Default)]
pub struct BootOptions {
    /// When set, skip loading filesystem config and use this (tests).
    pub config: Option<AgentConfigFile>,
}

pub struct Booted {
    pub state: Arc<DaemonState>,
    pub mcp: Arc<McpHub>,
    pub config: AgentConfigFile,
}

/// Load config, open store, connect MCP, build `RunExecutor` + `DaemonState`.
pub async fn boot_host(opts: BootOptions) -> Result<Booted, BootError> {
    let config = match opts.config {
        Some(c) => c,
        None => load_config_file().map_err(|e| BootError::Msg(e.to_string()))?,
    };
    let default_approval_mode = config
        .permissions
        .approval_mode()
        .map_err(|e| BootError::Msg(e.to_string()))?;
    let plan_continuation_mode = config
        .permissions
        .plan_continuation_mode()
        .map_err(|e| BootError::Msg(e.to_string()))?;
    config
        .capabilities
        .validate()
        .map_err(|e| BootError::Msg(e.to_string()))?;

    // ---- 安全域：受保护路径 → 账本 → 闸门链 → 可热替换槽位 ----
    //
    // 顺序有讲究：审计日志要先于安全引擎创建（引擎把它作为命中旁路），
    // 而账本与受保护路径表必须与 `SwappableGovernance` **分开**持有，
    // 否则每次 `[security]` 热重载都会把 Run 级计数与用户追加路径清零。
    let protection = Arc::new(ProtectionRegistry::for_host(
        data_dir(),
        &config.security.protected.extra,
    ));
    let security_ledger: Arc<dyn Ledger> = Arc::new(MemoryLedger::new());
    let audit = config
        .daemon
        .audit_log
        .then(|| AuditLog::new(audit_log_path()));
    if let Some(log) = &audit {
        // 保留期来自 `[security].audit_keep_days`（0 = 永久）。启动时修剪一次；
        // 审计是 append-only 旁路，这里只按时间删旧行，不做大小滚动。
        log.prune_older_than(config.security.audit_keep_days);
    }
    let security_engine = Arc::new(build_security_engine(
        &config,
        &protection,
        &security_ledger,
        audit.as_ref(),
    )?);
    let security_slot = Arc::new(SecuritySlot::new(security_engine.clone()));

    // 「临时放开」跨热重载共享同一个 `Arc`：用户点开 30 分钟后改一次别的设置，
    // 不该把刚放开的窗口悄悄关掉。到期由后台任务收回，不依赖用户的下一次操作。
    let security_relax = Arc::new(crate::security_relax::Relax::new());
    tokio::spawn(security_relax.clone().run());
    let governance = Arc::new(SwappableGovernance::new(Arc::new(
        build_governance(&config, security_engine)?.with_relax(security_relax.flag()),
    )));
    // 工作区级收紧：每条 Run 按自己的工作区现取，避免多个工作区共用同一份策略。
    let workspace_governance = workspace_governance_factory(
        &config,
        &security_ledger,
        audit.as_ref(),
        security_relax.flag(),
    );
    // 单条 MCP 配置非法（端口受限、缺 command 等）只跳过该条，不阻止引擎启动。
    let (mcp_servers, mcp_invalid) = config.mcp.partition_valid();
    for (name, err) in &mcp_invalid {
        warn!(server = %name, error = %err, "mcp server config invalid; skipped");
    }
    config
        .index
        .validate()
        .map_err(|e| BootError::Msg(e.to_string()))?;
    config
        .daemon
        .validate()
        .map_err(|e| BootError::Msg(e.to_string()))?;
    config
        .runtime
        .validate()
        .map_err(|e| BootError::Msg(e.to_string()))?;
    config
        .model
        .validate()
        .map_err(|e| BootError::Msg(e.to_string()))?;

    let local_model_base = Arc::new(RwLock::new(config.model.clone()));
    let merged_model =
        sync_plan_fetch::initial_model_section(local_model_base.read().await.clone()).await;
    let router = Arc::new(RwLock::new(
        ModelRouter::from_section(&merged_model, laji_model::builtin_price_table())
            .map_err(|e| BootError::Msg(format!("model routing: {e}")))?,
    ));
    sync_plan_fetch::spawn_sync_plan_poll(local_model_base.clone(), router.clone());

    let windows_shell = config
        .tools
        .shell
        .windows_shell()
        .map_err(|e| BootError::Msg(e.to_string()))?;

    std::fs::create_dir_all(data_dir()).map_err(|e| BootError::Msg(e.to_string()))?;
    std::fs::create_dir_all(runtime_dir()).map_err(|e| BootError::Msg(e.to_string()))?;

    let sqlite =
        Arc::new(SqliteStore::open(&state_db_path()).map_err(|e| BootError::Msg(e.to_string()))?);
    let store = sqlite.clone() as Arc<dyn laji_core::SessionStore>;
    let checkpoints = sqlite.clone() as Arc<dyn laji_core::CheckpointStore>;
    store.migrate().map_err(|e| BootError::Msg(e.to_string()))?;

    let memory_policy = MemoryPolicy::from_section(&config.memory);
    // 供空闲归纳 ticker 注入（executor 会 move 走 memory / memory_policy 本体）。
    let induction_policy = memory_policy.clone();
    // 归纳调用的模型：`[memory].induction_model` 非空时按 profile 名解析；
    // 空或未知一律回落 `routing.default`（与 Run 主环路同一套 profile 体系）。
    let induction_model_config = match router.read().await.resolve(&ModelRequest {
        profile: config.memory.induction_model.clone(),
        ..Default::default()
    }) {
        Ok(cfg) => cfg,
        Err(error) => {
            warn!(
                error = %error,
                profile = %config.memory.induction_model,
                "induction model profile unresolved; falling back to routing.default"
            );
            router.read().await.default_profile().clone()
        }
    };

    init_memory_ops_enabled(config.daemon.memory_ops_log_enabled());
    if config.daemon.memory_ops_log_enabled() {
        info!(
            dir = %laji_core::memory_ops_dir().display(),
            "memory ops audit log enabled (mens0 recall/retain/commit per session)"
        );
    }
    if config.daemon.model_interaction_log_enabled() {
        info!(
            dir = %laji_core::model_interactions_dir().display(),
            "model interaction debug log enabled (per-session JSONL)"
        );
    }

    // 「信任外部工具的只读自述」是全局一票否决：全局没开时，某个 server 自己开了
    // `trust_annotations` 也不生效。注解由 server 自报、可伪造，全局开关是用户对
    // 「我不信这套自述」的唯一表达处。
    let mcp_servers: Vec<_> = mcp_servers
        .into_iter()
        .map(|mut s| {
            s.trust_annotations = s.trust_annotations && config.security.trust_mcp_readonly;
            s
        })
        .collect();

    // 按需连接：启动只登记 [[mcp.servers]]，OAuth/握手在用户点「启用 / 重连」时由 ReloadMcpServer 触发。
    let mcp = McpHub::new(&mcp_servers);
    let mcp_status = mcp.status().await;

    let harness_overlay = {
        let p = config.capabilities.harness_presets_path.trim();
        if p.is_empty() {
            None
        } else {
            Some(std::path::Path::new(p))
        }
    };
    let harness_catalog =
        laji_core::HarnessPresetCatalog::load_builtin_with_overlay(harness_overlay)
            .map_err(|e| BootError::Msg(format!("harness presets: {e}")))?;
    let mut harness = HarnessRegistry::new(&config.capabilities, harness_catalog);
    harness.register_tool_provider(Arc::new(
        BuiltinToolProvider::with_tools_config(
            windows_shell,
            config.tools.shell_guard.clone(),
            config.tools.clone(),
        )
        .with_read_limits(ReadPageLimits::from_context(
            config.context.read_min_limit,
            config.context.read_page_max_chars,
        )),
    ));
    harness.register_tool_provider(Arc::new(McpToolProvider::new(mcp.clone())));
    for provider in PluginToolProvider::load_all() {
        harness.register_tool_provider(provider);
    }
    let tools = harness
        .build_tool_registry()
        .await
        .map_err(|e| BootError::Msg(e.to_string()))?;

    for name in missing_core_tools(&tools) {
        warn!(tool = %name, "core builtin missing from registry — agent may fall back to shell");
    }
    info!(
        tool_count = tools.definitions().len(),
        "tools registered (builtin + MCP + index)"
    );

    let session_tool_cache = Arc::new(SessionToolCache::with_read_budget(
        config.runtime.session_tool_cache,
        config.runtime.session_tool_cache_max_entries as usize,
        config.context.read_max_chars_per_path as u64,
    ));
    let read_content_cache = Arc::new(ReadContentCache::new(
        config.runtime.read_content_cache,
        config.runtime.read_content_cache_max_entries as usize,
    ));
    let memory = open_memory_store(&config.memory, &memory_policy, sqlite.clone())?;
    let induction_memory = memory.clone();
    let agent_graph: Arc<dyn laji_core::AgentGraphStore> = sqlite.clone();
    let subagent_pending = laji_runtime::SubagentPendingRegistry::default();
    let subagent_steer = laji_runtime::SubagentSteerRegistry::default();
    let mut extensions = laji_extensions::ExtensionRegistry::new();
    extensions.register_runtime_backend(Arc::new(laji_extensions::DockerRuntimeBackend::new(
        config.runtime.subagent.docker_image.clone(),
    )));
    extensions.load_plugin_context_layers();
    let extensions = Arc::new(extensions);
    let profiles_overlay = {
        let p = config.context.prompt_profiles_path.trim();
        if p.is_empty() {
            None
        } else {
            Some(std::path::Path::new(p))
        }
    };
    let system_prompt_composer = laji_extensions::build_system_prompt_composer(profiles_overlay)
        .expect("load prompt profile catalog");
    let harness = Arc::new(harness);
    let executor = RunExecutor {
        store: store.clone(),
        model: wrap_model_client_with_interaction_log(
            build_model_client(&config.model),
            &config.daemon,
        ),
        tools,
        governance,
        workspace_governance: std::sync::RwLock::new(Some(workspace_governance)),
        capabilities: config.capabilities.clone(),
        bus: EventBus::default(),
        control: RunControlPlane::new(CancelRegistry::default(), ApprovalRegistry::default()),
        tool_cancel: Arc::new(ToolCancelRegistry::default()),
        hooks: Arc::new(
            HookRunner::load_from_plugins()
                .with_guard(Arc::new(SecurityHookGuard::new(security_slot.clone()))),
        ),
        event_subscribers: Arc::new(EventSubscriberRegistry::default()),
        audit: audit.clone(),
        context_budget: ContextBudget::from_section(&config.context),
        checkpoints,
        context: ContextEngine::new(
            laji_rag::build_pipeline(
                &config.rag,
                Some(memory.clone()),
                memory_policy.clone(),
                config.tools.web.clone(),
                Vec::new(),
            ),
            &config.context,
            &config.model.vision_fallback,
        ),
        runtime: std::sync::RwLock::new(config.runtime.clone()),
        plan_continuation_mode,
        router,
        session_tool_cache,
        read_content_cache,
        planner: build_planner(&config.planner),
        memory,
        memory_policy,
        extensions,
        harness,
        tools_config: config.tools.clone(),
        hints_config: std::sync::RwLock::new(config.hints.clone()),
        agent_graph,
        subagent_pending,
        subagent_steer,
        intent_router: None,
        query_refiner: None,
        system_prompt_composer,
        sandbox_port: laji_tools::default_sandbox_port(),
        gate: std::sync::OnceLock::new(),
    };
    match executor.recover_interrupted().await {
        Ok(0) => {}
        Ok(n) => warn!(
            count = n,
            "reconciled tool history and closed interrupted runs from previous host"
        ),
        Err(e) => warn!(error = %e, "recover_interrupted failed; continuing"),
    }
    executor.spawn_stall_watchdog();

    // 保留期（`[daemon].state_keep_days`，默认 30 天）：0 = 永不删，只有用户显式设 0 才全留。
    // 按会话粒度清掉更早的活动 —— `run_events` 是只增表，不清就只会把每个会话的读取
    // 都拖成秒级（本机实测 2840 万行 / 10 GB）。
    //
    // 默认扔到后台（`prune_in_background`）：删一个会话可能涉及十几万行，卡在启动路径上
    // 就是又一次「未响应」—— 而清理本来不该被用户看见。
    //
    // 必须排在 `recover_interrupted` 之后：那个函数把上次残留的非终态轮标成 Failed，
    // 而剪枝的守卫会跳过含非终态轮的会话。放在前面的话，用户被卡死后强杀留下的半死
    // 轮次正好让它们自己那一卡被跳过 —— 最该砍的一刀砍空，还得再重启几次。
    if config.daemon.state_keep_days > 0 {
        let keep_days = config.daemon.state_keep_days;
        let summary_keep_days = config.daemon.summary_keep_days;
        if config.daemon.prune_in_background {
            tokio::spawn(prune_history_past_retention(
                sqlite.clone(),
                keep_days,
                summary_keep_days,
            ));
        } else {
            prune_history_past_retention(sqlite.clone(), keep_days, summary_keep_days).await;
        }
    }

    // ---- 空闲记忆归纳 ticker ----
    //
    // 与上面「临时放开」到期收回同一处注册后台任务。开关关闭时
    // `spawn_induction_scheduler` 直接返回 `None`：不启动 ticker、不调模型、不碰库。
    //
    // 依赖全部是真件：候选队列写 `state.db.memory_profile_candidates`，水位跨重启持久化，
    // 材料只取会话摘要行 + 用户 remember 的事实（不发会话正文），模型调用走
    // `[memory].induction_model` / `routing.default`。作业按**每个**有会话摘要的工作区
    // 分别判定阈值，未达阈一律不调模型。
    {
        let _induction_ticker = spawn_induction_scheduler(InductionJobDeps {
            store: sqlite.clone(),
            sessions: store.clone(),
            memory: induction_memory,
            model: build_model_client(&config.model),
            model_config: induction_model_config,
            policy: induction_policy,
            config: laji_runtime::InductionConfig::from_section(&config.memory),
        });
    }

    crate::lifecycle::spawn_mcp_tool_sync(mcp.clone(), executor.tools.clone());
    let shutdown = Arc::new(Notify::new());
    // 连接器分两份：全局（config.toml，agent 面）与 workspace（桌宠家），互不合并。
    let workspace_mcp = crate::workspace_mcp::WorkspaceMcp::new(config.security.trust_mcp_readonly);
    let state = Arc::new(DaemonState {
        started: std::time::Instant::now(),
        socket_path: std::sync::Mutex::new(std::path::PathBuf::from("in-process")),
        store: store.clone(),
        executor,
        mcp_status,
        local_model_base,
        default_approval_mode,
        default_tool_surface: laji_core::ToolSurface::parse_config(
            &config.context.default_tool_surface,
        ),
        shutdown: shutdown.clone(),
        audit: audit.clone(),
        security: security_slot,
        security_ledger,
        security_relax,
        workspace_mcp,
    });

    Ok(Booted { state, mcp, config })
}

/// 与 Host 启动一致：按 `[memory].backend` 打开 SSOT（CLI / 排查用）。
pub fn open_memory_store(
    section: &MemorySection,
    policy: &MemoryPolicy,
    sqlite: Arc<SqliteStore>,
) -> Result<Arc<dyn MemoryStore>, BootError> {
    match section.backend {
        MemoryBackend::Mens0Embedded => {
            let db = if section.mens0_db_path.trim().is_empty() {
                mens0_db_path()
            } else {
                std::path::PathBuf::from(section.mens0_db_path.trim())
            };
            set_memory_backend_label("mens0_embedded");
            info!(db = %db.display(), "memory backend: mens0 embedded");
            let mem = laji_mens0::Mens0MemoryStore::open(&db, section)
                .map_err(|e| BootError::Msg(format!("mens0 embedded: {e}")))?;
            Ok(mem)
        }
        MemoryBackend::Legacy => {
            sqlite.set_memory_write_gate(policy.write_gate.clone());
            set_memory_backend_label("legacy");
            info!("memory backend: legacy state.db memory_entries");
            Ok(sqlite as Arc<dyn MemoryStore>)
        }
    }
}

/// `[security]` → 安全引擎（含审计旁路）。
pub(crate) fn build_security_engine(
    config: &AgentConfigFile,
    protection: &Arc<ProtectionRegistry>,
    ledger: &Arc<dyn Ledger>,
    audit: Option<&AuditLog>,
) -> Result<laji_security::SecurityEngine, BootError> {
    let mut engine =
        laji_policy::build_security_engine(&config.security, protection.clone(), ledger.clone())
            .map_err(|e| BootError::Msg(e.to_string()))?;
    if let Some(log) = audit {
        engine = engine.with_audit(Arc::new(AuditLogSecuritySink::new(log.clone())));
    }
    Ok(engine)
}

/// 工作区级治理工厂（每个工作区缓存一份）。
///
/// 每条 Run 按自己的工作区现取：多个工作区并存时，A 仓库的收紧不该落到 B 的 Run 上。
/// `ReloadLocalConfig` 会重建整份工厂，让新的全局 `[security]` 立刻成为收紧基线。
///
/// 审计旁路在这里重新挂一遍：工作区链是老链路，不重置的话收紧后的 Run 会绕开审计。
pub(crate) fn workspace_governance_factory(
    config: &AgentConfigFile,
    ledger: &Arc<dyn Ledger>,
    audit: Option<&AuditLog>,
    relaxed: Arc<std::sync::atomic::AtomicBool>,
) -> Arc<laji_runtime::WorkspaceGovernanceFactory> {
    let base = config.clone();
    let ledger = ledger.clone();
    let audit = audit.cloned();
    let cache: Arc<
        std::sync::Mutex<
            std::collections::HashMap<
                std::path::PathBuf,
                Option<Arc<dyn laji_core::ports::governance::GovernanceEngine>>,
            >,
        >,
    > = Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));
    Arc::new(move |workspace: &std::path::Path| {
        if let Some(hit) = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(workspace)
        {
            return hit.clone();
        }
        let built = build_workspace_governance(
            workspace,
            &base,
            &ledger,
            audit.as_ref(),
            &relaxed,
        );
        cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(workspace.to_path_buf(), built.clone());
        built
    })
}

/// 把 `<workspace>/.laji/config.toml` 叠到全局配置上，产出一条只会更严的治理链。
fn build_workspace_governance(
    workspace: &std::path::Path,
    base: &AgentConfigFile,
    ledger: &Arc<dyn Ledger>,
    audit: Option<&AuditLog>,
    relaxed: &Arc<std::sync::atomic::AtomicBool>,
) -> Option<Arc<dyn laji_core::ports::governance::GovernanceEngine>> {
    let workspace_config = match laji_core::workspace_config::load_workspace_config(workspace) {
        Ok(Some(config)) => config,
        Ok(None) => return None,
        Err(error) => {
            // 写坏的收紧文件不能当成「没配置」静默放过，但也不该因此挡住整条 Run：
            // 记录后沿用全局链，用户能从日志里看到并修文件。
            warn!(workspace = %workspace.display(), error = %error, "workspace config ignored");
            return None;
        }
    };
    let mut config = base.clone();
    let report = workspace_config.tighten(&mut config);
    if !report.rejected.is_empty() {
        warn!(
            workspace = %workspace.display(),
            rejected = %report.rejected.join(", "),
            "workspace config tried to loosen global settings; ignored"
        );
    }
    if report.applied.is_empty() {
        return None;
    }
    let protection = Arc::new(ProtectionRegistry::for_host(
        data_dir(),
        &config.security.protected.extra,
    ));
    let engine = match build_security_engine(&config, &protection, ledger, audit) {
        Ok(engine) => Arc::new(engine),
        Err(error) => {
            warn!(workspace = %workspace.display(), error = %error, "workspace security engine failed");
            return None;
        }
    };
    match build_governance(&config, engine) {
        Ok(governance) => Some(Arc::new(governance.with_relax(relaxed.clone()))),
        Err(error) => {
            warn!(workspace = %workspace.display(), error = %error, "workspace governance failed");
            None
        }
    }
}

/// `[permissions]` + 已挂审计的 `SecurityEngine` → 完整治理链（安全闸门 → preset → 权限链）。
pub(crate) fn build_governance(
    config: &AgentConfigFile,
    security: Arc<laji_security::SecurityEngine>,
) -> Result<ChainedGovernanceEngine, BootError> {
    let policy = laji_policy::BuiltinPolicyEngine::from_config(&config.permissions)
        .map_err(|e| BootError::Msg(e.to_string()))?;
    Ok(ChainedGovernanceEngine::with_security(policy, security))
}

/// 按保留期清 `state.db` 历史，后台执行。
///
/// 两件事必须同时成立：① 走 `spawn_blocking`，因为 SQLite 调用是同步阻塞的，直接在 async
/// worker 上跑会把整个 runtime 一起堵住；② 删除粒度是「一个会话一个事务」（见
/// `SqliteStore::prune_history_before`），写锁只被短时持有，同时进来的 UI 查询不会被拖住。
async fn prune_history_past_retention(
    store: Arc<SqliteStore>,
    keep_days: u32,
    summary_keep_days: u32,
) {
    let keep_ms = i64::from(keep_days) * 86_400_000;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let cutoff = now_ms - keep_ms;
    // `0` = 结论永不过期；否则按它自己的天数走（可以比时间线长，也可以更短）。
    let summary_cutoff = if summary_keep_days == 0 {
        i64::MIN
    } else {
        now_ms - i64::from(summary_keep_days) * 86_400_000
    };
    match tokio::task::spawn_blocking(move || {
        store.prune_history_with_summary_cutoff(cutoff, summary_cutoff)
    })
    .await
    {
        Ok(Ok(0)) => {}
        Ok(Ok(runs)) => info!(
            runs,
            keep_days, summary_keep_days, "pruned state.db history past the retention window"
        ),
        Ok(Err(error)) => warn!(error = %error, "state.db history prune failed"),
        Err(error) => warn!(error = %error, "state.db history prune task join failed"),
    }
}

#[cfg(test)]
mod workspace_governance_tests {
    use super::*;
    use laji_core::ports::governance::GovernanceEngine;
    use laji_core::ports::policy::{ApprovalMode, PolicyDecision, PolicyRequest, SandboxPolicy};
    use laji_core::ports::tool::ToolKind;
    use std::sync::atomic::AtomicBool;

    fn temp_workspace(tag: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "laji-ws-config-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join(".laji")).expect("create workspace");
        base
    }

    fn write_config(workspace: &std::path::Path, body: &str) {
        std::fs::write(workspace.join(".laji/config.toml"), body).expect("write workspace config");
    }

    fn ledger() -> Arc<dyn Ledger> {
        Arc::new(MemoryLedger::new())
    }

    fn write_tool_decision(
        engine: &Arc<dyn GovernanceEngine>,
        workspace: &std::path::Path,
    ) -> PolicyDecision {
        let request = PolicyRequest {
            tool_name: "builtin:write_file",
            kind: ToolKind::Write,
            arguments_json: r#"{"path":"a.txt","content":"x"}"#,
            mode: ApprovalMode::Auto,
            sandbox_policy: SandboxPolicy::Unspecified,
            run_id: "",
            workspace_root: workspace.to_str().expect("utf8 workspace"),
            sandbox_fs_isolated: true,
        };
        engine.evaluate_tool(&request, None).decision
    }

    #[test]
    fn workspace_deny_list_reaches_a_real_run_chain() {
        let workspace = temp_workspace("deny");
        write_config(
            &workspace,
            "[permissions]\ndeny = [\"tool:builtin:write_file\"]\n",
        );
        let base = AgentConfigFile::default();
        let relaxed = Arc::new(AtomicBool::new(false));

        let tightened = build_workspace_governance(&workspace, &base, &ledger(), None, &relaxed)
            .expect("workspace config should produce a tightened chain");
        match write_tool_decision(&tightened, &workspace) {
            PolicyDecision::Deny(_) => {}
            other => panic!("expected deny under workspace deny list, got {other:?}"),
        }
    }

    #[test]
    fn workspace_cannot_undo_a_global_deny() {
        let workspace = temp_workspace("loosen");
        // 全局已经拒掉写入；工作区文件把 deny 写成空数组属于放宽。
        write_config(&workspace, "[permissions]\ndeny = []\n");
        let mut base = AgentConfigFile::default();
        base.permissions.deny = vec!["tool:builtin:write_file".to_string()];
        let relaxed = Arc::new(AtomicBool::new(false));

        assert!(
            build_workspace_governance(&workspace, &base, &ledger(), None, &relaxed).is_none(),
            "没有任何键生效时必须退回全局链，而不是造一条更松的链"
        );
    }

    #[test]
    fn workspace_without_config_uses_the_global_chain() {
        let workspace = temp_workspace("empty");
        let base = AgentConfigFile::default();
        let relaxed = Arc::new(AtomicBool::new(false));
        assert!(build_workspace_governance(&workspace, &base, &ledger(), None, &relaxed).is_none());
    }

    #[test]
    fn factory_only_tightens_the_workspace_that_declares_it() {
        let tight = temp_workspace("factory-tight");
        write_config(
            &tight,
            "[permissions]\ndeny = [\"tool:builtin:write_file\"]\n",
        );
        let clean = temp_workspace("factory-clean");

        let factory = workspace_governance_factory(
            &AgentConfigFile::default(),
            &ledger(),
            None,
            Arc::new(AtomicBool::new(false)),
        );
        assert!(factory(&tight).is_some(), "声明了收紧的工作区应拿到专用链");
        assert!(factory(&clean).is_none(), "没声明的工作区不能受影响");
        // 第二取同一工作区命中缓存，仍是同一条链。
        let first = factory(&tight).expect("cached chain");
        let second = factory(&tight).expect("cached chain again");
        assert!(Arc::ptr_eq(&first, &second), "同一工作区应复用缓存的链");
    }
}
