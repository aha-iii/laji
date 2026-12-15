//! `AgentDaemon` gRPC：健康检查与版本。

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use laji_core::{
    data_dir, load_config_file, validate_workspace_root, DeferDecision, McpTransportKind,
    MemoryBackend, MemoryEntry, MemorySource, MemoryWriteOutcome, MemoryWriteRequest,
    ToolDefinition, ToolKind,
};
use laji_mcp::{McpError, McpHub, ServerState, ServerStatus};
use laji_protocol::v1::{
    ClearModelKeyRequest, ClearModelKeyResponse, DeferredMemoryInfo, DescribeModelKeysRequest,
    DescribeModelKeysResponse, GetMcpPromptRequest, GetMcpPromptResponse, IndexStatusRequest,
    IndexStatusResponse, ListDeferredMemoriesRequest, ListDeferredMemoriesResponse,
    ListMcpPromptsRequest, ListMcpPromptsResponse, ListMcpServersRequest, ListMcpServersResponse,
    ListMemoryRequest, ListMemoryResponse, ListModelProfilesRequest, ListModelProfilesResponse,
    ListPluginsRequest, ListPluginsResponse, LogoutMcpServerRequest, LogoutMcpServerResponse,
    McpPromptArgument, McpPromptInfo, McpPromptMessage, McpResourceInfo, McpServerState,
    MemoryEntryInfo, ModelKeyStatus, ModelProfileInfo, PluginInfo, RebuildIndexRequest,
    RebuildIndexResponse, ReloadLocalConfigRequest, ReloadLocalConfigResponse,
    ReloadMcpServerRequest, ReloadMcpServerResponse, ResolveDeferredMemoryRequest,
    ResolveDeferredMemoryResponse, RevokeMemoryRequest, RevokeMemoryResponse, SetModelKeyRequest,
    SetModelKeyResponse, SupersedeMemoryRequest, SupersedeMemoryResponse, WriteMemoryRequest,
    WriteMemoryResponse,
};
use laji_protocol::{
    AgentDaemon, GetConfigRequest, GetConfigResponse, GetSecurityCatalogRequest,
    GetSecurityCatalogResponse, GetUserInfoRequest, GetUserInfoResponse, GetVersionRequest,
    GetVersionResponse, ListToolsRequest, ListToolsResponse, McpServerStatus, PingRequest,
    PingResponse, ProtectedPathGroup, SetSecurityRelaxRequest, SetSecurityRelaxResponse,
    ShutdownRequest, ShutdownResponse, ToolInfo, UpdateConfigRequest, UpdateConfigResponse,
    VERSION,
};
use tonic::{Request, Response, Status};
use tracing::info;

use crate::reload_local_config;
use crate::state::DaemonState;

/// `workspace_root` 参数：空 = 全局清单（`config.toml`）；非空 = 该目录自己的
/// 连接器清单（`<workspace>/.laji/pet-mcp.json`）。两者互不合并。
fn workspace_arg(raw: &str) -> Option<std::path::PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(std::path::PathBuf::from(trimmed))
    }
}

/// 同一个值的第二条通道：宠物侧 Python 存根是预生成的二进制，加字段要现成的
/// protoc 才能重生成，所以它改用 gRPC metadata 传目录。字段优先，字段空才看 metadata。
fn workspace_meta<T>(request: &Request<T>) -> Option<std::path::PathBuf> {
    request
        .metadata()
        .get("x-laji-workspace-root")
        .and_then(|v| v.to_str().ok())
        .and_then(workspace_arg)
}

pub struct DaemonServiceImpl {
    pub state: Arc<DaemonState>,
    pub mcp: Arc<McpHub>,
}

fn mcp_state_proto(s: ServerState) -> i32 {
    (match s {
        ServerState::Online => McpServerState::Online,
        ServerState::Failed => McpServerState::Failed,
        ServerState::Disconnected => McpServerState::Disconnected,
        ServerState::Reconnecting => McpServerState::Reconnecting,
        ServerState::NeedsAuth => McpServerState::NeedsAuth,
    }) as i32
}

fn transport_label(t: McpTransportKind) -> &'static str {
    match t {
        McpTransportKind::Stdio => "stdio",
        McpTransportKind::Http => "http",
    }
}

fn server_status_proto(s: &ServerStatus) -> McpServerStatus {
    McpServerStatus {
        name: s.name.clone(),
        remote_name: s.info.name.clone(),
        remote_version: s.info.version.clone(),
        tool_count: s.tool_count as u32,
        error: s.error.clone().unwrap_or_default(),
        transport: transport_label(s.transport).to_string(),
        resource_count: s.resource_count as u32,
        prompt_count: s.prompt_count as u32,
        last_refresh_ms: s.last_refresh_ms,
        last_error: s.last_error.clone().unwrap_or_default(),
        state: mcp_state_proto(s.state),
        url: s.url.clone(),
    }
}

async fn collect_mcp_resources(mcp: &McpHub) -> Vec<McpResourceInfo> {
    let mut out = Vec::new();
    for (server, resources, templates) in mcp.resources().await {
        for r in resources {
            out.push(McpResourceInfo {
                server: server.clone(),
                uri: r.uri,
                name: r.name.unwrap_or_default(),
                description: r.description.unwrap_or_default(),
                mime_type: r.mime_type.unwrap_or_default(),
                is_template: false,
            });
        }
        for t in templates {
            out.push(McpResourceInfo {
                server: server.clone(),
                uri: t.uri_template,
                name: t.name.unwrap_or_default(),
                description: t.description.unwrap_or_default(),
                mime_type: t.mime_type.unwrap_or_default(),
                is_template: true,
            });
        }
    }
    out
}

fn map_mcp_err(e: McpError) -> Status {
    match e {
        McpError::Protocol(m) if m.contains("unknown mcp server") => Status::not_found(m),
        McpError::Closed => Status::unavailable("mcp server offline"),
        McpError::Rpc(r) if r.code == -32602 => Status::invalid_argument(r.message),
        other => Status::internal(other.to_string()),
    }
}

/// 记忆 scope：canonical workspace 键（与 Run 管线同域）+ `.laji/memory.md` 导出视图路径。
///
/// 键必须走 [`laji_core::workspace::workspace_key`]（去掉 Windows `\\?\` 前缀），
/// 否则查到的是另一套条目，删除也治不住导出复活。
fn memory_scope(workspace: &str) -> Result<(String, std::path::PathBuf), Status> {
    let ws = workspace.trim();
    if ws.is_empty() {
        return Err(Status::invalid_argument("workspace is required"));
    }
    let root = validate_workspace_root(ws).map_err(|e| Status::invalid_argument(e.to_string()))?;
    Ok((
        laji_core::workspace::workspace_key(&root),
        laji_core::memory::project_memory_path(&root),
    ))
}

/// 当前 `[memory].backend`；仅用于 UI 展示（`mens0_embedded` / `legacy`）。
fn memory_backend_label() -> String {
    match load_config_file().unwrap_or_default().memory.backend {
        MemoryBackend::Mens0Embedded => "mens0_embedded".to_string(),
        MemoryBackend::Legacy => "legacy".to_string(),
    }
}

/// 记忆写入用请求：source = `user_confirmed`、confidence = 1.0（用户亲手写的东西不打折）。
fn settings_memory_write(workspace_id: &str, content: &str) -> MemoryWriteRequest {
    MemoryWriteRequest {
        workspace_id: workspace_id.to_string(),
        content: content.to_string(),
        source: MemorySource::UserConfirmed,
        confidence: Some(1.0),
        tool_name: Some("settings:memory".to_string()),
        tool_call_id: None,
        user_confirmed_inferred: true,
    }
}

fn memory_entry_info(entry: MemoryEntry) -> MemoryEntryInfo {
    MemoryEntryInfo {
        id: entry.id,
        content: entry.content,
        source: entry.source.as_str().to_string(),
        confidence: entry.confidence as f64,
        created_at_ms: entry.created_at_ms,
        supersedes: entry.supersedes.unwrap_or_default(),
        revoked: entry.revoked,
        tool_name: entry.tool_name.unwrap_or_default(),
        tool_call_id: entry.tool_call_id.unwrap_or_default(),
    }
}

/// 把写入门控结果摊平成 proto 字段；`ok = false` 时 UI 只展示 reason。
fn write_outcome_parts(outcome: MemoryWriteOutcome) -> (bool, String, String, String) {
    match outcome {
        MemoryWriteOutcome::Appended { id } => (true, "appended".into(), id, String::new()),
        MemoryWriteOutcome::Duplicate { existing_id } => (
            true,
            "duplicate".into(),
            existing_id,
            "identical entry already exists".into(),
        ),
        MemoryWriteOutcome::Rejected { reason } => {
            (false, "rejected".into(), String::new(), reason)
        }
        MemoryWriteOutcome::Conflict {
            existing_id,
            reason,
        } => (false, "conflict".into(), existing_id, reason),
        // 挂起不是成功也不是拒绝：`ok = false` 但状态单独一档，UI 据此显示「待裁决」而非「失败」。
        MemoryWriteOutcome::Deferred { reason } => {
            (false, "deferred".into(), String::new(), reason)
        }
    }
}

/// 单行 + 长度校验；与 `laji_core::memory::append_note` 同规则，提前挡住空串 / 换行。
fn validate_memory_content(content: &str) -> Result<&str, Status> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err(Status::invalid_argument("content must not be empty"));
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(Status::invalid_argument(
            "content must be a single line; write one entry per fact",
        ));
    }
    Ok(trimmed)
}

#[tonic::async_trait]
impl AgentDaemon for DaemonServiceImpl {
    async fn ping(&self, _request: Request<PingRequest>) -> Result<Response<PingResponse>, Status> {
        Ok(Response::new(PingResponse {
            version: VERSION.to_string(),
            uptime_ms: self.state.started.elapsed().as_millis() as u64,
            socket_path: self.state.endpoint_display(),
        }))
    }

    async fn get_version(
        &self,
        _request: Request<GetVersionRequest>,
    ) -> Result<Response<GetVersionResponse>, Status> {
        Ok(Response::new(GetVersionResponse {
            version: VERSION.to_string(),
            git_sha: option_env!("LAJI_GIT_SHA").unwrap_or("dev").to_string(),
        }))
    }

    /// 本机 OS 会话身份（无凭证）。字段语义见 `daemon.proto` `GetUserInfoResponse`。
    async fn get_user_info(
        &self,
        _request: Request<GetUserInfoRequest>,
    ) -> Result<Response<GetUserInfoResponse>, Status> {
        let username = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .unwrap_or_default();
        let home_dir = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        let hostname = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_default();
        Ok(Response::new(GetUserInfoResponse {
            username,
            home_dir,
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            hostname,
            data_dir: data_dir().to_string_lossy().to_string(),
            daemon_version: VERSION.to_string(),
        }))
    }

    async fn list_tools(
        &self,
        request: Request<ListToolsRequest>,
    ) -> Result<Response<ListToolsResponse>, Status> {
        let from_meta = workspace_meta(&request);
        let workspace = workspace_arg(&request.into_inner().workspace_root).or(from_meta);
        if let Some(workspace) = workspace {
            // workspace 面：只管这个目录自己的连接器（`<ws>/.laji/pet-mcp.json`）。
            // 全局清单里的 server 一个都不列——两边是两份清单，不是一张表的两个视图。
            let tools: Vec<ToolInfo> = self
                .state
                .workspace_mcp
                .tools(&workspace)
                .await
                .into_iter()
                .map(|t| tool_info_from_definition(&t.definition(), true))
                .collect();
            let mcp_servers = self
                .state
                .workspace_mcp
                .status(&workspace)
                .await
                .into_iter()
                .map(|s| server_status_proto(&s))
                .collect();
            return Ok(Response::new(ListToolsResponse {
                tools,
                mcp_servers,
                resources: Vec::new(),
            }));
        }
        let registered: HashSet<String> = self
            .state
            .executor
            .tools
            .definitions()
            .iter()
            .map(|d| d.name.clone())
            .collect();
        let mut tools: Vec<ToolInfo> = self
            .state
            .executor
            .tools
            .definitions()
            .into_iter()
            .map(|d| tool_info_from_definition(&d, false))
            .collect();
        for server in self.mcp.server_names().await {
            for tool in self.mcp.catalog_tools_for(&server).await {
                let name = tool.name().to_string();
                if registered.contains(&name) {
                    continue;
                }
                tools.push(tool_info_from_definition(&tool.definition(), true));
            }
        }
        let mcp_servers = self
            .mcp
            .status()
            .await
            .into_iter()
            .map(|s| server_status_proto(&s))
            .collect();
        let resources = collect_mcp_resources(&self.mcp).await;
        Ok(Response::new(ListToolsResponse {
            tools,
            mcp_servers,
            resources,
        }))
    }

    async fn shutdown(
        &self,
        _request: Request<ShutdownRequest>,
    ) -> Result<Response<ShutdownResponse>, Status> {
        // 统计仍在执行的 Run 仅供客户端提示；不等待其完成。进程退出后这些 Run
        // 停留在非终态。下次启动先恢复已落库的工具结果，再关闭旧的 Run。
        let active_runs = self
            .state
            .store
            .list_unfinished_runs()
            .map(|runs| runs.len() as u32)
            .unwrap_or(0);
        info!(active_runs, "shutdown requested via RPC");
        self.state.shutdown.notify_one();
        Ok(Response::new(ShutdownResponse { active_runs }))
    }

    async fn index_status(
        &self,
        request: Request<IndexStatusRequest>,
    ) -> Result<Response<IndexStatusResponse>, Status> {
        let workspace = validate_workspace_root(&request.into_inner().workspace_root)
            .map_err(|e| Status::invalid_argument(e.to_string()))?;
        // 代码索引已下线（见 docs/代码检索去索引化-设计与迁移.md）：仓库检索改由
        // `builtin:grep`（ripgrep 子进程）承担。保留 RPC 形状以免破坏既有客户端，
        // 恒返回 enabled = false。
        Ok(Response::new(IndexStatusResponse {
            workspace_root: workspace.to_string_lossy().to_string(),
            enabled: false,
            ..Default::default()
        }))
    }

    async fn rebuild_index(
        &self,
        _request: Request<RebuildIndexRequest>,
    ) -> Result<Response<RebuildIndexResponse>, Status> {
        // 索引已移除：没有可重建的东西，也不再依赖 workspace 建索引。
        Err(Status::failed_precondition(
            "code index has been removed; repository search now runs through builtin:grep (ripgrep)",
        ))
    }

    async fn list_mcp_servers(
        &self,
        request: Request<ListMcpServersRequest>,
    ) -> Result<Response<ListMcpServersResponse>, Status> {
        let from_meta = workspace_meta(&request);
        let workspace = workspace_arg(&request.into_inner().workspace_root).or(from_meta);
        let servers = match workspace {
            Some(workspace) => self.state.workspace_mcp.status(&workspace).await,
            None => self.mcp.status().await,
        }
        .into_iter()
        .map(|s| server_status_proto(&s))
        .collect();
        Ok(Response::new(ListMcpServersResponse { servers }))
    }

    async fn reload_mcp_server(
        &self,
        request: Request<ReloadMcpServerRequest>,
    ) -> Result<Response<ReloadMcpServerResponse>, Status> {
        let from_meta = workspace_meta(&request);
        let req = request.into_inner();
        let name = req.name;
        if name.trim().is_empty() {
            return Err(Status::invalid_argument("name must not be empty"));
        }
        if let Some(workspace) = workspace_arg(&req.workspace_root).or(from_meta) {
            // workspace 清单的连接器**不进全局工具表**：重连只影响之后开始的宠物 Run
            // （它们在 `CreateRun` 时取当时已发现的工具），agent 面的 Run 一概不受影响。
            let (status, added, removed) = self
                .state
                .workspace_mcp
                .reload(&workspace, &name, req.authorize)
                .await
                .map_err(map_mcp_err)?;
            info!(
                server = %name,
                workspace = %workspace.display(),
                added = added.len(),
                removed = removed.len(),
                "workspace mcp server reloaded via RPC"
            );
            return Ok(Response::new(ReloadMcpServerResponse {
                server: Some(server_status_proto(&status)),
                tools_added: added,
                tools_removed: removed,
            }));
        }
        let (status, added, removed) = self
            .mcp
            .reload(&name, req.authorize)
            .await
            .map_err(map_mcp_err)?;
        let prefix = McpHub::namespace(&name);
        let new_tools = self.mcp.tools_for(&name).await;
        let (sync_added, sync_removed) = self
            .state
            .executor
            .tools
            .replace_namespace(&prefix, new_tools)
            .map_err(|e| Status::internal(e.to_string()))?;
        info!(
            server = %name,
            added = sync_added.len(),
            removed = sync_removed.len(),
            "mcp server reloaded via RPC"
        );
        Ok(Response::new(ReloadMcpServerResponse {
            server: Some(server_status_proto(&status)),
            tools_added: added,
            tools_removed: removed,
        }))
    }

    async fn logout_mcp_server(
        &self,
        request: Request<LogoutMcpServerRequest>,
    ) -> Result<Response<LogoutMcpServerResponse>, Status> {
        let from_meta = workspace_meta(&request);
        let req = request.into_inner();
        let name = req.name;
        if name.trim().is_empty() {
            return Err(Status::invalid_argument("name must not be empty"));
        }
        if let Some(workspace) = workspace_arg(&req.workspace_root).or(from_meta) {
            let status = self
                .state
                .workspace_mcp
                .logout(&workspace, &name)
                .await
                .map_err(map_mcp_err)?;
            info!(
                server = %name,
                workspace = %workspace.display(),
                "workspace mcp server logged out via RPC"
            );
            return Ok(Response::new(LogoutMcpServerResponse {
                server: Some(server_status_proto(&status)),
            }));
        }
        let status = self.mcp.logout(&name).await.map_err(map_mcp_err)?;
        let prefix = McpHub::namespace(&name);
        let (_, sync_removed) = self
            .state
            .executor
            .tools
            .replace_namespace(&prefix, Vec::new())
            .map_err(|e| Status::internal(e.to_string()))?;
        info!(
            server = %name,
            removed = sync_removed.len(),
            "mcp server logged out via RPC"
        );
        Ok(Response::new(LogoutMcpServerResponse {
            server: Some(server_status_proto(&status)),
        }))
    }

    async fn list_mcp_prompts(
        &self,
        request: Request<ListMcpPromptsRequest>,
    ) -> Result<Response<ListMcpPromptsResponse>, Status> {
        let server = request.into_inner().server;
        let filter = if server.trim().is_empty() {
            None
        } else {
            Some(server.as_str())
        };
        let rows = self.mcp.prompts(filter).await.map_err(map_mcp_err)?;
        let prompts = rows
            .into_iter()
            .map(|(srv, p)| McpPromptInfo {
                server: srv,
                name: p.name,
                description: p.description.unwrap_or_default(),
                arguments: p
                    .arguments
                    .into_iter()
                    .map(|a| McpPromptArgument {
                        name: a.name,
                        description: a.description.unwrap_or_default(),
                        required: a.required,
                    })
                    .collect(),
            })
            .collect();
        Ok(Response::new(ListMcpPromptsResponse { prompts }))
    }

    async fn get_mcp_prompt(
        &self,
        request: Request<GetMcpPromptRequest>,
    ) -> Result<Response<GetMcpPromptResponse>, Status> {
        let req = request.into_inner();
        if req.server.trim().is_empty() || req.name.trim().is_empty() {
            return Err(Status::invalid_argument(
                "server and name must not be empty",
            ));
        }
        let args: BTreeMap<String, String> = req.arguments.into_iter().collect();
        let result = self
            .mcp
            .get_prompt(&req.server, &req.name, &args)
            .await
            .map_err(map_mcp_err)?;
        let messages = result
            .messages
            .into_iter()
            .map(|m| McpPromptMessage {
                role: m.role.clone(),
                text: m.render_text(),
            })
            .collect();
        Ok(Response::new(GetMcpPromptResponse {
            description: result.description.unwrap_or_default(),
            messages,
        }))
    }

    async fn list_model_profiles(
        &self,
        _request: Request<ListModelProfilesRequest>,
    ) -> Result<Response<ListModelProfilesResponse>, Status> {
        let router = self.state.executor.router.read().await;
        let profiles = router
            .list_profiles()
            .into_iter()
            .map(|(name, cfg)| ModelProfileInfo {
                name,
                provider: cfg.provider,
                model_id: cfg.model_id,
                supports_tools: cfg.supports_tools,
                supports_reasoning: cfg.supports_reasoning,
            })
            .collect();
        Ok(Response::new(ListModelProfilesResponse {
            default_profile: router.default_profile_name().to_string(),
            task_routing: router.has_task_routing(),
            stage_routing: router.has_stage_routing(),
            profiles,
        }))
    }

    async fn reload_local_config(
        &self,
        _request: Request<ReloadLocalConfigRequest>,
    ) -> Result<Response<ReloadLocalConfigResponse>, Status> {
        reload_local_config::reload_local_config(&self.state, &self.mcp)
            .await
            .map(Response::new)
    }

    /// 客户端解密后的 API key 推进内存表，下一个请求立即用上（无需 reload / restart）。
    /// 日志里只出现 scope 与结果，key 本身不经过任何日志路径。
    async fn set_model_key(
        &self,
        request: Request<SetModelKeyRequest>,
    ) -> Result<Response<SetModelKeyResponse>, Status> {
        let req = request.into_inner();
        let present = laji_model::runtime_keys::set(&req.model, &req.api_key);
        info!(
            model = %req.model.trim(),
            present,
            "model key updated in daemon memory"
        );
        Ok(Response::new(SetModelKeyResponse { present }))
    }

    async fn clear_model_key(
        &self,
        request: Request<ClearModelKeyRequest>,
    ) -> Result<Response<ClearModelKeyResponse>, Status> {
        let req = request.into_inner();
        let cleared = laji_model::runtime_keys::clear(&req.model);
        info!(model = %req.model.trim(), cleared, "model key cleared in daemon memory");
        Ok(Response::new(ClearModelKeyResponse { cleared }))
    }

    /// 客户端据此判断“这个模型现在能不能发请求”：内存表 + env 回退两条线都说清楚。
    async fn describe_model_keys(
        &self,
        _request: Request<DescribeModelKeysRequest>,
    ) -> Result<Response<DescribeModelKeysResponse>, Status> {
        let env_present = |name: &str| -> bool {
            !name.is_empty()
                && std::env::var(name)
                    .map(|v| !v.trim().is_empty())
                    .unwrap_or(false)
        };
        let router = self.state.executor.router.read().await;
        let mut keys: Vec<ModelKeyStatus> = router
            .list_profiles()
            .into_iter()
            .map(|(name, cfg)| ModelKeyStatus {
                present: laji_model::runtime_keys::get(&name).is_some(),
                api_key_env: cfg.api_key_env.trim().to_string(),
                env_present: env_present(cfg.api_key_env.trim()),
                model: name,
            })
            .collect();
        drop(router);
        // 内存里还留着、config 已删掉的 profile 也报出来（客户端才能清掉残留）。
        let known: HashSet<String> = keys.iter().map(|k| k.model.clone()).collect();
        for scope in laji_model::runtime_keys::scopes() {
            if scope.is_empty() || known.contains(&scope) {
                continue;
            }
            keys.push(ModelKeyStatus {
                present: true,
                api_key_env: String::new(),
                env_present: false,
                model: scope,
            });
        }
        // 全局回退条目：`model` 为空串，对应 profile 未声明 `api_key_env` 的分支。
        keys.push(ModelKeyStatus {
            model: String::new(),
            present: laji_model::runtime_keys::global().is_some(),
            api_key_env: "LAJI_API_KEY".to_string(),
            env_present: env_present("LAJI_API_KEY"),
        });
        let laji_env_present = env_present("LAJI_API_KEY");
        Ok(Response::new(DescribeModelKeysResponse {
            keys,
            laji_env_present,
        }))
    }

    async fn list_plugins(
        &self,
        _request: Request<ListPluginsRequest>,
    ) -> Result<Response<ListPluginsResponse>, Status> {
        let registry_path = laji_plugin::plugins_registry_path();
        let plugins = match laji_plugin::load_registry(&registry_path) {
            Ok(reg) => laji_plugin::list_runtime_plugins(&reg)
                .into_iter()
                .map(|p| PluginInfo {
                    id: p.id,
                    version: p.version,
                    path: p.path.display().to_string(),
                    enabled: p.enabled,
                    skill_count: p.skill_count as u32,
                    mcp_count: p.mcp_count as u32,
                    rule_count: p.rule_count as u32,
                    workbench_count: p.workbench_count as u32,
                    context_layer_count: p.context_layer_count as u32,
                    expert_count: p.expert_count as u32,
                })
                .collect(),
            Err(_) => Vec::new(),
        };
        Ok(Response::new(ListPluginsResponse {
            registry_path: registry_path.display().to_string(),
            plugins,
        }))
    }

    async fn list_memory(
        &self,
        request: Request<ListMemoryRequest>,
    ) -> Result<Response<ListMemoryResponse>, Status> {
        let (workspace_id, markdown_path) = memory_scope(&request.into_inner().workspace)?;
        let mut entries = self
            .state
            .executor
            .memory
            .list_active(&workspace_id)
            .map_err(|e| Status::internal(e.to_string()))?;
        entries.sort_by_key(|e| e.created_at_ms);
        Ok(Response::new(ListMemoryResponse {
            workspace_id,
            markdown_path: markdown_path.display().to_string(),
            backend: memory_backend_label(),
            entries: entries.into_iter().map(memory_entry_info).collect(),
        }))
    }

    async fn write_memory(
        &self,
        request: Request<WriteMemoryRequest>,
    ) -> Result<Response<WriteMemoryResponse>, Status> {
        let req = request.into_inner();
        let content = validate_memory_content(&req.content)?.to_string();
        let (workspace_id, markdown_path) = memory_scope(&req.workspace)?;
        let memory = self.state.executor.memory.clone();
        let outcome = memory
            .write(&settings_memory_write(&workspace_id, &content))
            .map_err(|e| Status::internal(e.to_string()))?;
        let (ok, outcome_label, entry_id, reason) = write_outcome_parts(outcome);
        refresh_memory_view(&*memory, &workspace_id, &markdown_path);
        Ok(Response::new(WriteMemoryResponse {
            ok,
            outcome: outcome_label,
            entry_id,
            reason,
        }))
    }

    async fn revoke_memory(
        &self,
        request: Request<RevokeMemoryRequest>,
    ) -> Result<Response<RevokeMemoryResponse>, Status> {
        let req = request.into_inner();
        let (workspace_id, markdown_path) = memory_scope(&req.workspace)?;
        let memory = self.state.executor.memory.clone();
        let removed = memory
            .revoke_in_workspace(&workspace_id, req.id.trim())
            .map_err(|e| Status::internal(e.to_string()))?;
        if !removed {
            return Err(Status::not_found(format!(
                "memory id not found: {}",
                req.id.trim()
            )));
        }
        refresh_memory_view(&*memory, &workspace_id, &markdown_path);
        Ok(Response::new(RevokeMemoryResponse {
            ok: true,
            reason: String::new(),
        }))
    }

    /// 挂起待裁决的候选事实。
    ///
    /// 候选会反复被仲裁器产出（同一待决问题每次裁决前都会再挂一条），所以这里直接按未裁决
    /// 队列返回，不做事前聚合——聚合属于裁决层（`resolve` 幂等），而不是读层猜测哪条“重复”。
    async fn list_deferred_memories(
        &self,
        request: Request<ListDeferredMemoriesRequest>,
    ) -> Result<Response<ListDeferredMemoriesResponse>, Status> {
        let (workspace_id, _markdown_path) = memory_scope(&request.into_inner().workspace)?;
        let memory = self.state.executor.memory.clone();
        let items = memory
            .list_deferred(&workspace_id)
            .map_err(|e| Status::internal(e.to_string()))?;
        let defers = items
            .into_iter()
            .map(|d| {
                // 对照正文要能看到“将被取代的那条到底是什么”，否则“采纳/维持”无法判断；条目已不在
                // （被别的路径撤销）就留空，不是错误。
                let conflicts_with_content = d
                    .conflicts_with_id
                    .as_deref()
                    .and_then(|id| memory.get(id).ok().flatten())
                    .filter(|entry| entry.workspace_id == workspace_id)
                    .map(|e| e.content)
                    .unwrap_or_default();
                DeferredMemoryInfo {
                    id: d.id,
                    candidate_content: d.candidate_content,
                    conflicts_with_id: d.conflicts_with_id.unwrap_or_default(),
                    conflicts_with_content,
                    reason: d.reason,
                    created_at_ms: d.created_at_ms,
                }
            })
            .collect();
        Ok(Response::new(ListDeferredMemoriesResponse {
            workspace_id,
            defers,
        }))
    }

    /// 裁决一条挂起项：采纳候选（先取代冲突条目）或维持既有条目。
    ///
    /// 幂等：id 不存在或已裁决过 → `ok = false` + `reason`，**不是**错误——两个客户端（面板与
    /// CLI）可能先后点同一个条，第二个应当只是看到“已裁决过”，而不是弹一个找不到的错误。
    async fn resolve_deferred_memory(
        &self,
        request: Request<ResolveDeferredMemoryRequest>,
    ) -> Result<Response<ResolveDeferredMemoryResponse>, Status> {
        let req = request.into_inner();
        let id = req.id.trim().to_string();
        if id.is_empty() {
            return Err(Status::invalid_argument("id must not be empty"));
        }
        let (workspace_id, markdown_path) = memory_scope(&req.workspace)?;
        let memory = self.state.executor.memory.clone();
        let decision = if req.accept {
            DeferDecision::Accept
        } else {
            DeferDecision::Dismiss
        };
        let applied = memory
            .resolve_deferred_in_workspace(&workspace_id, &id, decision)
            .map_err(|e| Status::internal(e.to_string()))?;
        if !applied {
            return Ok(Response::new(ResolveDeferredMemoryResponse {
                ok: false,
                entry_id: String::new(),
                reason: "no open deferred memory with that id".into(),
            }));
        }
        if req.accept {
            refresh_memory_view(&*memory, &workspace_id, &markdown_path);
        }
        Ok(Response::new(ResolveDeferredMemoryResponse {
            ok: true,
            entry_id: String::new(),
            reason: String::new(),
        }))
    }

    async fn supersede_memory(
        &self,
        request: Request<SupersedeMemoryRequest>,
    ) -> Result<Response<SupersedeMemoryResponse>, Status> {
        let req = request.into_inner();
        let content = validate_memory_content(&req.content)?.to_string();
        let (workspace_id, markdown_path) = memory_scope(&req.workspace)?;
        let memory = self.state.executor.memory.clone();
        let outcome = memory
            .supersede(
                req.id.trim(),
                &settings_memory_write(&workspace_id, &content),
            )
            .map_err(|e| Status::internal(e.to_string()))?;
        let (ok, outcome_label, entry_id, reason) = write_outcome_parts(outcome);
        if ok {
            refresh_memory_view(&*memory, &workspace_id, &markdown_path);
        }
        Ok(Response::new(SupersedeMemoryResponse {
            ok,
            outcome: outcome_label,
            entry_id,
            reason,
        }))
    }

    /// 生效配置的只读面：只返回白名单键的当前生效值（密钥类字段永不出现）。
    ///
    /// 「生效值」用 `load_config_file()` 现读盘 —— 与 `ReloadLocalConfig` 读的是同一份文件，
    /// 因此界面显示的就是 daemon 启动 / 重载会用的值（防「UI 与配置不同源」）。
    async fn get_config(
        &self,
        _request: Request<GetConfigRequest>,
    ) -> Result<Response<GetConfigResponse>, Status> {
        let cfg = laji_core::load_config_file().map_err(|e| Status::internal(e.to_string()))?;
        Ok(Response::new(GetConfigResponse {
            config_path: laji_core::config::config_file_path().display().to_string(),
            entries: crate::services::config_rpc::entries(&cfg),
        }))
    }

    /// 改白名单键：校验 → 保注释编辑 → 原子替换 → 热重载 → 回读生效值。
    ///
    /// 校验不过直接 INVALID_ARGUMENT（**不做部分写入**）；重载失败不改回文件 ——
    /// 那样用户的编辑仍是他的意图，错误原因随 `error` 回给界面提示。
    async fn update_config(
        &self,
        request: Request<UpdateConfigRequest>,
    ) -> Result<Response<UpdateConfigResponse>, Status> {
        let values: std::collections::BTreeMap<String, String> =
            request.into_inner().values.into_iter().collect();
        if values.is_empty() {
            return Err(Status::invalid_argument("没有要改的键"));
        }
        let path = laji_core::config::config_file_path();
        let current = std::fs::read_to_string(&path).unwrap_or_default();
        let next = crate::services::config_rpc::apply(&current, &values)
            .map_err(Status::invalid_argument)?;
        crate::services::config_rpc::write_atomic(&path, &next)
            .map_err(|e| Status::internal(format!("写 config.toml 失败：{e}")))?;
        // 热重载：`[runtime]` 等改动即改即生效（与 `ReloadLocalConfig` 同一条路）。
        let report = reload_local_config::reload_local_config(&self.state, &self.mcp).await?;
        // 回读生效值：以重载后**读回**的值为准，不做乐观更新。
        let cfg = laji_core::load_config_file().map_err(|e| Status::internal(e.to_string()))?;
        let entries = values
            .keys()
            .filter_map(|k| crate::services::config_rpc::entry_for(&cfg, k))
            .collect();
        Ok(Response::new(UpdateConfigResponse {
            entries,
            error: report.error,
        }))
    }

    /// 设置页只读展示用：当前生效的受保护路径分组 + 出厂硬拒清单。
    ///
    /// 清单的来源是 `laji-security` 编译期常量与当前 `ProtectionRegistry`（含用户在
    /// `[security.protected].extra` 追加的条目），客户端不持有副本，避免两处漂移。
    async fn get_security_catalog(
        &self,
        _request: Request<GetSecurityCatalogRequest>,
    ) -> Result<Response<GetSecurityCatalogResponse>, Status> {
        let engine = self.state.security.get();
        let groups = engine
            .protection()
            .map(|reg| {
                reg.groups()
                    .iter()
                    .map(|g| ProtectedPathGroup {
                        id: g.id.to_string(),
                        label: g.label.to_string(),
                        entries: g.entries.iter().map(|e| e.raw.clone()).collect(),
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(Response::new(GetSecurityCatalogResponse {
            protected_groups: groups,
            hard_deny: laji_security::hard_deny::builtin_catalog(),
        }))
    }

    /// 临时放开：`minutes = 0` 立即收回。
    ///
    /// 只降级「需要确认」，受保护路径与出厂硬拒仍拒绝——放开模式是「这段时间别问我」，
    /// 不是「关掉安全域」。到期由 `Relax::run` 的后台任务收回。
    async fn set_security_relax(
        &self,
        request: Request<SetSecurityRelaxRequest>,
    ) -> Result<Response<SetSecurityRelaxResponse>, Status> {
        let minutes = request.into_inner().minutes;
        let seconds_left = self.state.security_relax.set(minutes);
        Ok(Response::new(SetSecurityRelaxResponse { seconds_left }))
    }
}

/// 变更后立刻重导 `.laji/memory.md`，避免 UI 显示与其导出视图短暂不一致。
/// 失败只告警：md 是视图，下一次 Run 启动 / `remember` 也会重导。
fn refresh_memory_view(
    memory: &dyn laji_core::MemoryStore,
    workspace_id: &str,
    markdown_path: &std::path::Path,
) {
    if let Err(e) = memory.export_markdown(workspace_id, markdown_path) {
        tracing::warn!(
            workspace_id,
            path = %markdown_path.display(),
            error = %e,
            "memory markdown export after settings edit failed"
        );
    }
}

fn tool_info_from_definition(d: &ToolDefinition, disabled: bool) -> ToolInfo {
    use laji_protocol::v1::ToolKind as ProtoKind;
    ToolInfo {
        name: d.name.clone(),
        description: d.description.clone(),
        kind: match d.kind {
            ToolKind::ReadOnly => ProtoKind::ReadOnly,
            ToolKind::Write => ProtoKind::Write,
            ToolKind::Execute => ProtoKind::Execute,
        } as i32,
        parameters_schema_json: serde_json::to_string(&d.parameters_schema)
            .unwrap_or_else(|_| "{}".to_string()),
        disabled,
    }
}
