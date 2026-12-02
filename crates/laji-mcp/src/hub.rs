//! `McpHub`：daemon 侧的 MCP server 聚合。
//!
//! ```text
//! config [[mcp.servers]] ──► McpHub::new（登记槽位）──► ReloadMcpServer / reload ──► 每个 server：
//!     stdio: StdioServer::spawn        http: HttpTransport::connect + McpClient::connect_with
//!     └► discover：tools/list、resources/list (+templates)、prompts/list ──► ServerSlot
//!     └► watcher 任务：
//!          notifications/tools/list_changed      → refresh tools    → McpHubEvent::ToolsChanged
//!          notifications/resources/list_changed  → refresh resources → ToolsChanged（read_resource 描述变了）
//!          notifications/prompts/list_changed    → refresh prompts
//!          client.closed()（运行中断连）          → 按 reconnect_max_attempts / 退避重连 → ToolsChanged
//! daemon 订阅 events：收到 ToolsChanged 后 `ToolRegistry::replace_namespace("mcp:<server>:", hub.tools_for(server))`。
//! ```
//!
//! 工具替换发生在共享注册表上；正在执行的 Run 用的是开始时的快照，只有新 Run 看到变化。
//! 任何 server 的失败只影响它自己的槽位；`reload(name)` 可随时对单个 server 重连 + 重新发现。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use laji_core::{McpServerConfig, McpTransportKind, Tool, ToolKind};
use tokio::sync::{broadcast, mpsc, RwLock};
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::client::{
    McpClient, McpError, PromptResult, RemotePrompt, RemoteResource, RemoteResourceTemplate,
    RemoteTool, ServerInfo, ServerNotification,
};
use crate::http::HttpTransport;
use crate::tool::{McpTool, ReadResourceTool};

/// 握手阶段上限。首次 `npx -y <pkg>` 需要下载，比普通调用慢得多。
pub const STARTUP_TIMEOUT: Duration = Duration::from_secs(120);

/// `list_changed` 通知的合并窗口：server 常在一次变更里连发多条，等一会儿再刷新只刷一次。
const LIST_CHANGED_DEBOUNCE: Duration = Duration::from_millis(150);

/// 重连退避封顶。
const RECONNECT_BACKOFF_MAX: Duration = Duration::from_secs(60);

/// hub 事件广播容量；消费者（daemon 的 registry 同步任务）落后只会重复应用幂等替换。
const EVENT_CAPACITY: usize = 64;

/// server 连接状态；与 protobuf `McpServerState` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerState {
    Online,
    /// 启动 / 重载失败。
    Failed,
    /// 断连且已放弃自动重连。
    Disconnected,
    Reconnecting,
    /// HTTP OAuth：无有效 token 或已登出；须 `reload(..., authorize: true)` 才打开浏览器。
    NeedsAuth,
}

impl ServerState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Failed => "failed",
            Self::Disconnected => "disconnected",
            Self::Reconnecting => "reconnecting",
            Self::NeedsAuth => "needs_auth",
        }
    }
}

/// 一个 server 的元信息（`ListMcpServers` / `laji mcp list`）。
#[derive(Debug, Clone)]
pub struct ServerStatus {
    pub name: String,
    pub transport: McpTransportKind,
    /// http 的 URL；stdio 为空。
    pub url: String,
    pub state: ServerState,
    pub info: ServerInfo,
    pub tool_count: usize,
    pub resource_count: usize,
    pub prompt_count: usize,
    /// 最近一次成功发现的时间（Unix ms）；0 = 从未成功。
    pub last_refresh_ms: i64,
    /// 启动 / 重载失败原因；`None` 表示当前在线或曾经在线。
    pub error: Option<String>,
    /// 最近一次运行期错误（断连 / 刷新失败 / 重连失败）。
    pub last_error: Option<String>,
}

impl ServerStatus {
    fn new(cfg: &McpServerConfig) -> Self {
        Self {
            name: cfg.name.clone(),
            transport: cfg.transport_kind().unwrap_or_default(),
            url: if cfg.transport_kind().unwrap_or_default() == McpTransportKind::Http {
                cfg.url.clone()
            } else {
                String::new()
            },
            state: ServerState::Disconnected,
            info: ServerInfo::default(),
            tool_count: 0,
            resource_count: 0,
            prompt_count: 0,
            last_refresh_ms: 0,
            error: None,
            last_error: None,
        }
    }

    pub fn is_online(&self) -> bool {
        self.state == ServerState::Online
    }
}

/// `sync_from_config` 的增删改摘要。
#[derive(Debug, Clone, Default)]
pub struct McpSyncReport {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub reloaded: Vec<String>,
}

/// hub → daemon 的事件。
#[derive(Debug, Clone)]
pub enum McpHubEvent {
    /// 该 server 的工具集变化（热重载 / 重连 / `reload`）；用 `tools_for(server)` 取新集合。
    ToolsChanged { server: String },
}

/// 已连接会话：client + 子进程句柄（stdio）。
struct Session {
    client: Arc<McpClient>,
    /// stdio 子进程；drop 即 kill。
    _child: Option<tokio::process::Child>,
}

/// 一次成功发现的结果。
#[derive(Default)]
struct Discovery {
    tools: Vec<RemoteTool>,
    resources: Vec<RemoteResource>,
    templates: Vec<RemoteResourceTemplate>,
    prompts: Vec<RemotePrompt>,
}

struct ServerSlot {
    cfg: McpServerConfig,
    session: Option<Session>,
    status: ServerStatus,
    /// 发现到的全部工具（含用户禁用的）；`tools` 为注册到 Agent 的子集。
    catalog_tools: Vec<Arc<dyn Tool>>,
    tools: Vec<Arc<dyn Tool>>,
    resources: Vec<RemoteResource>,
    templates: Vec<RemoteResourceTemplate>,
    prompts: Vec<RemotePrompt>,
    watcher: Option<JoinHandle<()>>,
}

impl ServerSlot {
    fn new(cfg: McpServerConfig) -> Self {
        Self {
            status: ServerStatus::new(&cfg),
            cfg,
            session: None,
            catalog_tools: Vec::new(),
            tools: Vec::new(),
            resources: Vec::new(),
            templates: Vec::new(),
            prompts: Vec::new(),
            watcher: None,
        }
    }

    fn client(&self) -> Option<Arc<McpClient>> {
        self.session.as_ref().map(|s| s.client.clone())
    }

    /// 用发现结果重建工具集（`McpTool` × N + 可选 `read_resource`）。
    fn apply_discovery(&mut self, client: Arc<McpClient>, d: Discovery) {
        let kind = self.cfg.tool_kind().unwrap_or(ToolKind::Execute);
        let (mut tools, skipped) =
            build_tools(client.clone(), d.tools, kind, self.cfg.trust_annotations);
        for (name, reason) in &skipped {
            warn!(
                server = %client.server_name(),
                tool = %name,
                %reason,
                "mcp tool schema incompatible with model gateway; skipping tool"
            );
        }
        if !skipped.is_empty() {
            let summary: String = skipped
                .iter()
                .map(|(n, r)| format!("{n}: {r}"))
                .collect::<Vec<_>>()
                .join("; ");
            self.status.last_error = Some(format!(
                "{} tool(s) skipped (schema): {}",
                skipped.len(),
                summary.chars().take(400).collect::<String>()
            ));
        }
        if client.capabilities().has_resources()
            && (!d.resources.is_empty() || !d.templates.is_empty())
        {
            tools.push(Arc::new(ReadResourceTool::new(
                client.clone(),
                &d.resources,
                &d.templates,
            )) as Arc<dyn Tool>);
        }
        self.catalog_tools = tools;
        self.tools = filter_disabled_tools(
            &self.catalog_tools,
            &self.cfg.disabled_tools,
            &self.cfg.name,
        );
        self.status.tool_count = self.tools.len();
        self.status.resource_count = d.resources.len() + d.templates.len();
        self.status.prompt_count = d.prompts.len();
        self.status.last_refresh_ms = now_ms();
        self.status.info = client.server_info().clone();
        self.resources = d.resources;
        self.templates = d.templates;
        self.prompts = d.prompts;
    }

    fn drop_session(&mut self) {
        if let Some(w) = self.watcher.take() {
            w.abort();
        }
        self.session = None;
    }
}

/// 持有全部 server 会话；`Arc` 共享给 daemon 服务与后台 watcher。
pub struct McpHub {
    slots: RwLock<HashMap<String, ServerSlot>>,
    /// 配置顺序，供 `status()` 稳定输出。
    order: RwLock<Vec<String>>,
    events: broadcast::Sender<McpHubEvent>,
    /// watcher 断连时投递 server 名，由独立任务调用 `reconnect`（避免 `watch_server: Send` 与递归 async 类型循环）。
    reconnect_tx: mpsc::UnboundedSender<String>,
    /// 自引用（`Arc::new_cyclic`）：watcher 任务需要 `Weak<McpHub>` 回调刷新。
    self_weak: std::sync::Weak<McpHub>,
}

impl McpHub {
    /// 构造并逐个连接配置中的 server。单个失败只记录到 [`ServerStatus::error`]，不影响其它 server。
    /// 配置本身的合法性（名称、kind、transport 必填项）应在调用前用 `McpSection::validate` 检查。
    pub async fn connect_all(configs: &[McpServerConfig]) -> Arc<Self> {
        let hub = Self::new(configs);
        for cfg in configs {
            hub.connect_server(&cfg.name, false).await;
        }
        hub
    }

    /// 只登记配置、不连接（测试 / 延迟启动）。
    pub fn new(configs: &[McpServerConfig]) -> Arc<Self> {
        let (events, _) = broadcast::channel(EVENT_CAPACITY);
        let (reconnect_tx, mut reconnect_rx) = mpsc::unbounded_channel();
        let hub = Arc::new_cyclic(|weak| Self {
            slots: RwLock::new(
                configs
                    .iter()
                    .map(|c| (c.name.clone(), ServerSlot::new(c.clone())))
                    .collect(),
            ),
            order: RwLock::new(configs.iter().map(|c| c.name.clone()).collect()),
            events,
            reconnect_tx,
            self_weak: weak.clone(),
        });
        let worker = hub.clone();
        tokio::spawn(async move {
            while let Some(name) = reconnect_rx.recv().await {
                worker.reconnect(&name).await;
            }
        });
        hub
    }

    pub fn subscribe(&self) -> broadcast::Receiver<McpHubEvent> {
        self.events.subscribe()
    }

    pub async fn server_names(&self) -> Vec<String> {
        self.order.read().await.clone()
    }

    /// 全部 server 的全部工具（含 `read_resource`）。
    pub async fn tools(&self) -> Vec<Arc<dyn Tool>> {
        let slots = self.slots.read().await;
        let order = self.order.read().await;
        order
            .iter()
            .filter_map(|n| slots.get(n))
            .flat_map(|s| s.tools.iter().cloned())
            .collect()
    }

    /// 某个 server 当前的工具集；未知 / 离线 → 空。
    pub async fn tools_for(&self, server: &str) -> Vec<Arc<dyn Tool>> {
        self.slots
            .read()
            .await
            .get(server)
            .map(|s| s.tools.clone())
            .unwrap_or_default()
    }

    /// 发现到的全部 MCP 工具（含用户禁用）；UI 列表与 `ListTools` 合并用。
    pub async fn catalog_tools_for(&self, server: &str) -> Vec<Arc<dyn Tool>> {
        self.slots
            .read()
            .await
            .get(server)
            .map(|s| s.catalog_tools.clone())
            .unwrap_or_default()
    }

    /// 工具命名空间前缀，配合 `ToolRegistry::replace_namespace`。
    pub fn namespace(server: &str) -> String {
        format!("mcp:{server}:")
    }

    pub async fn status(&self) -> Vec<ServerStatus> {
        let slots = self.slots.read().await;
        let order = self.order.read().await;
        order
            .iter()
            .filter_map(|n| slots.get(n))
            .map(|s| s.status.clone())
            .collect()
    }

    pub async fn status_of(&self, server: &str) -> Option<ServerStatus> {
        self.slots
            .read()
            .await
            .get(server)
            .map(|s| s.status.clone())
    }

    /// 全部在线 server 的资源与模板：`(server, resources, templates)`。
    pub async fn resources(
        &self,
    ) -> Vec<(String, Vec<RemoteResource>, Vec<RemoteResourceTemplate>)> {
        let slots = self.slots.read().await;
        let order = self.order.read().await;
        order
            .iter()
            .filter_map(|n| slots.get(n))
            .filter(|s| s.status.is_online())
            .map(|s| (s.cfg.name.clone(), s.resources.clone(), s.templates.clone()))
            .collect()
    }

    /// `server = None` → 全部在线 server 的 prompt；未知 server → `Err`。
    pub async fn prompts(
        &self,
        server: Option<&str>,
    ) -> Result<Vec<(String, RemotePrompt)>, McpError> {
        let slots = self.slots.read().await;
        let order = self.order.read().await;
        let names: Vec<&String> = match server {
            Some(s) => {
                if !slots.contains_key(s) {
                    return Err(McpError::Protocol(format!("unknown mcp server {s:?}")));
                }
                vec![slots.get_key_value(s).map(|(k, _)| k).expect("checked")]
            }
            None => order.iter().collect(),
        };
        Ok(names
            .into_iter()
            .filter_map(|n| slots.get(n))
            .flat_map(|s| s.prompts.iter().cloned().map(|p| (s.cfg.name.clone(), p)))
            .collect())
    }

    /// `prompts/get`；server 离线 → `Closed`。
    pub async fn get_prompt(
        &self,
        server: &str,
        name: &str,
        arguments: &std::collections::BTreeMap<String, String>,
    ) -> Result<PromptResult, McpError> {
        let client = {
            let slots = self.slots.read().await;
            let slot = slots
                .get(server)
                .ok_or_else(|| McpError::Protocol(format!("unknown mcp server {server:?}")))?;
            slot.client().ok_or(McpError::Closed)?
        };
        client.get_prompt(name, arguments).await
    }

    pub async fn is_empty(&self) -> bool {
        self.slots
            .read()
            .await
            .values()
            .all(|s| s.session.is_none())
    }

    /// 重连 + 重新发现单个 server；返回 `(status, added, removed)`（工具名差异）。
    /// 未知名字 → `Err`；连接失败不是 `Err`（状态里体现）。
    pub async fn reload(
        &self,
        server: &str,
        authorize: bool,
    ) -> Result<(ServerStatus, Vec<String>, Vec<String>), McpError> {
        let before: Vec<String> = {
            let mut slots = self.slots.write().await;
            let slot = slots
                .get_mut(server)
                .ok_or_else(|| McpError::Protocol(format!("unknown mcp server {server:?}")))?;
            let names = slot.tools.iter().map(|t| t.name().to_string()).collect();
            if let Some(c) = slot.client() {
                c.close().await;
            }
            slot.drop_session();
            names
        };
        self.connect_server(server, authorize).await;
        let (status, after) = {
            let slots = self.slots.read().await;
            let slot = slots.get(server).expect("slot exists");
            (
                slot.status.clone(),
                slot.tools
                    .iter()
                    .map(|t| t.name().to_string())
                    .collect::<Vec<_>>(),
            )
        };
        let added = after
            .iter()
            .filter(|n| !before.contains(n))
            .cloned()
            .collect();
        let removed = before
            .iter()
            .filter(|n| !after.contains(n))
            .cloned()
            .collect();
        Ok((status, added, removed))
    }

    /// OAuth MCP 登出：删 token 缓存、断开会话，再以 `authorize=false` 重连（401 → `NeedsAuth`）。
    pub async fn logout(&self, server: &str) -> Result<ServerStatus, McpError> {
        {
            let mut slots = self.slots.write().await;
            let slot = slots
                .get_mut(server)
                .ok_or_else(|| McpError::Protocol(format!("unknown mcp server {server:?}")))?;
            if let Some(c) = slot.client() {
                c.close().await;
            }
            slot.drop_session();
            slot.tools.clear();
            slot.catalog_tools.clear();
            slot.status.tool_count = 0;
            slot.status.resource_count = 0;
            slot.status.prompt_count = 0;
            slot.status.error = None;
            slot.status.last_error = None;
        }
        crate::oauth::delete_tokens(server);
        self.connect_server(server, false).await;
        let _ = self.events.send(McpHubEvent::ToolsChanged {
            server: server.to_string(),
        });
        Ok(self
            .slots
            .read()
            .await
            .get(server)
            .map(|s| s.status.clone())
            .expect("slot exists"))
    }

    /// 按最新 `[[mcp.servers]]` 增删改槽位：移除的 shutdown；新增/改配置只更新槽位，**不**自动连接（由 `reload` RPC 触发）。
    pub async fn sync_from_config(&self, configs: &[McpServerConfig]) -> McpSyncReport {
        let new_names: std::collections::HashSet<String> =
            configs.iter().map(|c| c.name.clone()).collect();
        let old_names = self.order.read().await.clone();
        let mut removed: Vec<String> = old_names
            .iter()
            .filter(|n| !new_names.contains(*n))
            .cloned()
            .collect();
        removed.sort();

        for name in &removed {
            self.remove_server(name).await;
        }

        let mut added = Vec::new();
        let mut reloaded = Vec::new();
        let mut clients_to_close: Vec<Arc<McpClient>> = Vec::new();

        {
            let mut slots = self.slots.write().await;
            let mut order = self.order.write().await;
            *order = configs.iter().map(|c| c.name.clone()).collect();
            for cfg in configs {
                if !slots.contains_key(&cfg.name) {
                    slots.insert(cfg.name.clone(), ServerSlot::new(cfg.clone()));
                    added.push(cfg.name.clone());
                    continue;
                }
                let slot = slots.get_mut(&cfg.name).expect("inserted above");
                let changed = mcp_config_changed(&slot.cfg, cfg);
                if changed {
                    if let Some(c) = slot.client() {
                        clients_to_close.push(c);
                    }
                    slot.drop_session();
                    slot.catalog_tools.clear();
                    slot.tools.clear();
                    slot.cfg = cfg.clone();
                    slot.status.url =
                        if cfg.transport_kind().unwrap_or_default() == McpTransportKind::Http {
                            cfg.url.clone()
                        } else {
                            String::new()
                        };
                    slot.status.tool_count = 0;
                    slot.status.resource_count = 0;
                    slot.status.prompt_count = 0;
                    slot.status.state = ServerState::Disconnected;
                    slot.status.error = None;
                    slot.status.info = ServerInfo::default();
                    slot.status.last_refresh_ms = 0;
                    reloaded.push(cfg.name.clone());
                } else {
                    slot.cfg = cfg.clone();
                    if slot.session.is_some() && !slot.catalog_tools.is_empty() {
                        slot.tools = filter_disabled_tools(
                            &slot.catalog_tools,
                            &cfg.disabled_tools,
                            &cfg.name,
                        );
                        slot.status.tool_count = slot.tools.len();
                    }
                }
            }
        }

        for client in clients_to_close {
            client.close().await;
        }

        added.sort();
        reloaded.sort();
        McpSyncReport {
            added,
            removed,
            reloaded,
        }
    }

    async fn remove_server(&self, name: &str) {
        {
            let mut slots = self.slots.write().await;
            if let Some(slot) = slots.get_mut(name) {
                if let Some(c) = slot.client() {
                    c.close().await;
                }
                slot.drop_session();
                slot.tools.clear();
                slot.catalog_tools.clear();
            }
            slots.remove(name);
        }
        let mut order = self.order.write().await;
        order.retain(|n| n != name);
        let _ = self.events.send(McpHubEvent::ToolsChanged {
            server: name.to_string(),
        });
    }

    /// 关闭全部会话；子进程随 drop 结束。
    pub async fn shutdown(&self) {
        let mut slots = self.slots.write().await;
        for slot in slots.values_mut() {
            if let Some(c) = slot.client() {
                c.close().await;
            }
            slot.drop_session();
            slot.tools.clear();
            slot.catalog_tools.clear();
            slot.status.state = ServerState::Disconnected;
        }
    }

    // ------------------------------------------------------------------
    // 连接 / 发现 / 监听
    // ------------------------------------------------------------------

    /// 连接一个 server 并写入槽位；失败只更新状态。
    async fn connect_server(&self, name: &str, authorize_oauth: bool) {
        let cfg = match self.slots.read().await.get(name) {
            Some(s) => s.cfg.clone(),
            None => return,
        };
        match open_session(&cfg, authorize_oauth).await {
            Ok(session) => {
                let client = session.client.clone();
                let discovery = discover(&client).await;
                let mut slots = self.slots.write().await;
                let Some(slot) = slots.get_mut(name) else {
                    return;
                };
                match discovery {
                    Ok(d) => {
                        slot.apply_discovery(client.clone(), d);
                        slot.status.state = ServerState::Online;
                        slot.status.error = None;
                        info!(
                            server = %name,
                            remote = %client.server_info().name,
                            transport = cfg.transport_kind().map(|t| t.as_str()).unwrap_or("?"),
                            tools = slot.status.tool_count,
                            resources = slot.status.resource_count,
                            prompts = slot.status.prompt_count,
                            "mcp server connected"
                        );
                    }
                    Err(e) => {
                        warn!(server = %name, error = %e, "mcp discovery failed; server marked failed");
                        client.close().await;
                        slot.status.state = ServerState::Failed;
                        slot.status.error = Some(format!("discovery: {e}"));
                        slot.status.last_error = slot.status.error.clone();
                        slot.tools.clear();
                        slot.catalog_tools.clear();
                        return;
                    }
                }
                slot.session = Some(session);
                slot.watcher = Some(tokio::spawn(watch_server(
                    self.self_weak.clone(),
                    name.to_string(),
                    client,
                )));
            }
            Err(e) => {
                let mut slots = self.slots.write().await;
                if let Some(slot) = slots.get_mut(name) {
                    slot.tools.clear();
                    slot.catalog_tools.clear();
                    if e.is_needs_auth() {
                        info!(server = %name, "mcp server needs authentication");
                        slot.status.state = ServerState::NeedsAuth;
                        slot.status.error = None;
                        slot.status.last_error = None;
                    } else {
                        warn!(server = %name, error = %e, "mcp server unavailable; skipping");
                        slot.status.state = ServerState::Failed;
                        slot.status.error = Some(e.to_string());
                        slot.status.last_error = Some(e.to_string());
                    }
                }
            }
        }
    }

    /// `list_changed` 后重新发现并替换槽位内容；client 已换代（重连）时跳过。
    async fn refresh(&self, name: &str, client: &Arc<McpClient>) {
        let discovery = discover(client).await;
        let mut slots = self.slots.write().await;
        let Some(slot) = slots.get_mut(name) else {
            return;
        };
        if !slot.client().is_some_and(|c| Arc::ptr_eq(&c, client)) {
            return;
        }
        match discovery {
            Ok(d) => {
                let before: Vec<String> = slot.tools.iter().map(|t| t.name().to_string()).collect();
                slot.apply_discovery(client.clone(), d);
                let after: Vec<String> = slot.tools.iter().map(|t| t.name().to_string()).collect();
                let added = after.iter().filter(|n| !before.contains(n)).count();
                let removed = before.iter().filter(|n| !after.contains(n)).count();
                info!(server = %name, added, removed, tools = after.len(), "mcp tools refreshed");
            }
            Err(e) => {
                warn!(server = %name, error = %e, "mcp refresh failed; keeping previous tool set");
                slot.status.last_error = Some(format!("refresh: {e}"));
            }
        }
        drop(slots);
        let _ = self.events.send(McpHubEvent::ToolsChanged {
            server: name.to_string(),
        });
    }

    /// 断连后的自动重连；用尽次数后标记 Disconnected 并清空工具（模型看不到已死的工具）。
    async fn reconnect(&self, name: &str) {
        let cfg = match self.slots.read().await.get(name) {
            Some(s) => s.cfg.clone(),
            None => return,
        };
        {
            let mut slots = self.slots.write().await;
            let Some(slot) = slots.get_mut(name) else {
                return;
            };
            slot.session = None;
            slot.watcher = None;
            slot.status.last_error = Some("connection closed".into());
            slot.status.state = if cfg.reconnect_max_attempts == 0 {
                ServerState::Disconnected
            } else {
                ServerState::Reconnecting
            };
            if cfg.reconnect_max_attempts == 0 {
                slot.tools.clear();
                slot.catalog_tools.clear();
                slot.status.tool_count = 0;
            }
        }
        if cfg.reconnect_max_attempts == 0 {
            warn!(server = %name, "mcp server disconnected; auto-reconnect disabled");
            let _ = self.events.send(McpHubEvent::ToolsChanged {
                server: name.to_string(),
            });
            return;
        }
        for attempt in 1..=cfg.reconnect_max_attempts {
            let delay = cfg
                .reconnect_backoff()
                .saturating_mul(1u32 << (attempt - 1).min(6))
                .min(RECONNECT_BACKOFF_MAX);
            warn!(server = %name, attempt, delay_ms = delay.as_millis() as u64, "mcp server disconnected; reconnecting");
            tokio::time::sleep(delay).await;
            self.connect_server(name, false).await;
            let status = self
                .slots
                .read()
                .await
                .get(name)
                .map(|s| s.status.state.clone());
            if status.as_ref().is_some_and(|s| *s == ServerState::Online) {
                let _ = self.events.send(McpHubEvent::ToolsChanged {
                    server: name.to_string(),
                });
                return;
            }
            if status
                .as_ref()
                .is_some_and(|s| *s == ServerState::NeedsAuth)
            {
                warn!(server = %name, "mcp reconnect stopped: needs authentication");
                let _ = self.events.send(McpHubEvent::ToolsChanged {
                    server: name.to_string(),
                });
                return;
            }
            // connect_server 失败会把 state 置为 Failed；重连过程中保持 Reconnecting。
            if let Some(slot) = self.slots.write().await.get_mut(name) {
                slot.status.state = ServerState::Reconnecting;
            }
        }
        let mut slots = self.slots.write().await;
        if let Some(slot) = slots.get_mut(name) {
            slot.status.state = ServerState::Disconnected;
            slot.tools.clear();
            slot.catalog_tools.clear();
            slot.status.tool_count = 0;
            warn!(server = %name, attempts = cfg.reconnect_max_attempts, "mcp reconnect attempts exhausted");
        }
        drop(slots);
        let _ = self.events.send(McpHubEvent::ToolsChanged {
            server: name.to_string(),
        });
    }
}

/// 按 transport 建会话（含握手）；统一受 [`STARTUP_TIMEOUT`] 约束。
async fn open_session(cfg: &McpServerConfig, authorize_oauth: bool) -> Result<Session, McpError> {
    let kind = cfg
        .transport_kind()
        .map_err(|e| McpError::Protocol(e.to_string()))?;
    // kind 非法在这里暴露，而不是等到构造工具时才发现。
    cfg.tool_kind()
        .map_err(|e| McpError::Protocol(e.to_string()))?;
    match kind {
        McpTransportKind::Stdio => {
            let server = crate::stdio::spawn_with_timeout(cfg, STARTUP_TIMEOUT).await?;
            let (client, child) = server.into_parts();
            Ok(Session {
                client,
                _child: Some(child),
            })
        }
        McpTransportKind::Http => {
            let (transport, incoming) = HttpTransport::connect(cfg, authorize_oauth)?;
            let client = tokio::time::timeout(
                STARTUP_TIMEOUT,
                McpClient::connect_with(cfg.name.clone(), transport, incoming, cfg.timeout()),
            )
            .await
            .map_err(|_| McpError::Timeout(STARTUP_TIMEOUT))??;
            Ok(Session {
                client: Arc::new(client),
                _child: None,
            })
        }
    }
}

/// tools / resources / templates / prompts 全量发现；tools 失败即失败，其它能力失败只降级为空并 warn。
async fn discover(client: &Arc<McpClient>) -> Result<Discovery, McpError> {
    let tools = client.list_tools().await?;
    let name = client.server_name();
    let resources = client.list_resources().await.unwrap_or_else(|e| {
        warn!(server = %name, error = %e, "resources/list failed; continuing without resources");
        Vec::new()
    });
    let templates = client.list_resource_templates().await.unwrap_or_else(|e| {
        warn!(server = %name, error = %e, "resources/templates/list failed; continuing without templates");
        Vec::new()
    });
    let prompts = client.list_prompts().await.unwrap_or_else(|e| {
        warn!(server = %name, error = %e, "prompts/list failed; continuing without prompts");
        Vec::new()
    });
    Ok(Discovery {
        tools,
        resources,
        templates,
        prompts,
    })
}

/// 每个在线 server 一个：消费通知触发刷新；会话关闭时走重连。
async fn watch_server(hub: std::sync::Weak<McpHub>, name: String, client: Arc<McpClient>) {
    let mut notifications = client.subscribe_notifications();
    loop {
        tokio::select! {
            n = notifications.recv() => match n {
                Ok(ServerNotification::ToolsListChanged)
                | Ok(ServerNotification::ResourcesListChanged)
                | Ok(ServerNotification::PromptsListChanged) => {
                    // 合并突发通知：等一个窗口再刷新一次。
                    tokio::time::sleep(LIST_CHANGED_DEBOUNCE).await;
                    while notifications.try_recv().is_ok() {}
                    let Some(hub) = hub.upgrade() else { return };
                    hub.refresh(&name, &client).await;
                }
                Ok(ServerNotification::Other(_)) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => break,
            },
            _ = client.closed() => break,
        }
    }
    let Some(hub) = hub.upgrade() else { return };
    // 只有「未被 hub 主动替换」的关闭才算断连：reload / shutdown 会先 abort 本任务。
    let still_current = hub
        .slots
        .read()
        .await
        .get(&name)
        .and_then(|s| s.client())
        .is_some_and(|c| Arc::ptr_eq(&c, &client));
    if still_current {
        let _ = hub.reconnect_tx.send(name);
    }
}

fn mcp_remote_tool_name<'a>(full_name: &'a str, server: &str) -> Option<&'a str> {
    let prefix = format!("mcp:{server}:");
    full_name.strip_prefix(prefix.as_str())
}

/// 按 `[[mcp.servers]].disabled_tools` 过滤；`read_resource` 等无远端名的工具保留。
pub fn filter_disabled_tools(
    catalog: &[Arc<dyn Tool>],
    disabled: &[String],
    server: &str,
) -> Vec<Arc<dyn Tool>> {
    if disabled.is_empty() {
        return catalog.to_vec();
    }
    let blocked: HashSet<&str> = disabled.iter().map(|s| s.as_str()).collect();
    catalog
        .iter()
        .filter(|t| {
            mcp_remote_tool_name(t.name(), server).is_none_or(|remote| !blocked.contains(remote))
        })
        .cloned()
        .collect()
}

/// 把远端工具列表变成 `McpTool`；schema 与 LLM 网关不兼容的单个工具跳过，同 server 其它工具照常注册。
pub fn build_tools(
    client: Arc<McpClient>,
    remote: Vec<RemoteTool>,
    kind: ToolKind,
    trust_annotations: bool,
) -> (Vec<Arc<dyn Tool>>, Vec<(String, String)>) {
    use laji_core::prepare_and_validate_mcp_tool_parameters_schema;
    let mut tools = Vec::new();
    let mut skipped = Vec::new();
    for mut t in remote {
        match prepare_and_validate_mcp_tool_parameters_schema(&t.input_schema) {
            Ok(prepared) => {
                t.input_schema = prepared;
                tools.push(
                    Arc::new(McpTool::new(client.clone(), t, kind, trust_annotations))
                        as Arc<dyn Tool>,
                );
            }
            Err(reason) => skipped.push((t.name.clone(), reason)),
        }
    }
    (tools, skipped)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mcp_config_changed(a: &McpServerConfig, b: &McpServerConfig) -> bool {
    match (serde_json::to_string(a), serde_json::to_string(b)) {
        (Ok(left), Ok(right)) => left != right,
        _ => a.name != b.name,
    }
}
