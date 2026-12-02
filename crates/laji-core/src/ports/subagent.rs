//! **Port**：子 agent 的创建、等待与控制。
//!
//! 工具（`laji-tools`）从 [`RunContext`](crate::RunContext) 取 `Arc<dyn SubagentService>`；
//! 实现在 `laji-runtime`。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::domain::run::RunStatus;
use crate::error::AgentResult;

/// 子 agent 的类别；决定其工具集与审批模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SubagentKind {
    /// 只读工具集（`ApprovalMode::ReadOnly`），用于探索 / 检索 / 总结；无需任何审批。
    #[default]
    Explore,
    /// 继承父 Run 的审批模式与完整工具集；父 Run 为只读 / Plan 模式时不可用。
    General,
}

impl SubagentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Explore => "explore",
            Self::General => "general",
        }
    }
}

/// 子 Run 隔离形态（与 [`SubagentSpawnMode`] 正交）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SubagentIsolation {
    /// 空 history + HandoffPack（默认）。
    #[default]
    Handoff,
    /// 继承父 Run 完整 messages（CC fork）。
    Fork,
    /// 独立 git worktree 目录（CC worktree）。
    Worktree,
    /// 继承父 messages + 独立 worktree（fork 与 worktree 组合）。
    ForkWorktree,
    /// 远端 RuntimeBackend（Phase D；未配置 backend 时拒绝）。
    Remote,
}

impl SubagentIsolation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Handoff => "handoff",
            Self::Fork => "fork",
            Self::Worktree => "worktree",
            Self::ForkWorktree => "fork_worktree",
            Self::Remote => "remote",
        }
    }
}

/// 同步阻塞 vs 异步分离（持久化 spawn 边 / graph）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SubagentSpawnMode {
    #[default]
    Sync,
    Detached,
}

/// `builtin:subagent` 工具参数 `mode`：sync 阻塞等待，async 立即返回 child_run_id。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SubagentExecutionMode {
    #[default]
    Sync,
    Async,
}

impl SubagentExecutionMode {
    pub fn spawn_mode(self) -> SubagentSpawnMode {
        match self {
            Self::Sync => SubagentSpawnMode::Sync,
            Self::Async => SubagentSpawnMode::Detached,
        }
    }
}

impl SubagentSpawnMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sync => "sync",
            Self::Detached => "detached",
        }
    }
}

/// Graph / UI 作业状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentJobStatus {
    Pending,
    Running,
    Suspended,
    Completed,
    Failed,
    Cancelled,
}

impl SubagentJobStatus {
    pub fn from_run_status(status: RunStatus) -> Self {
        match status {
            RunStatus::Completed => Self::Completed,
            RunStatus::Failed => Self::Failed,
            RunStatus::Cancelled => Self::Cancelled,
            RunStatus::Created | RunStatus::Executing | RunStatus::AwaitingApproval => {
                Self::Running
            }
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

/// 持久化 spawn 边（`agent_spawn_edges` 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSpawnEdge {
    pub child_run_id: String,
    pub parent_run_id: String,
    pub root_run_id: String,
    pub depth: u32,
    pub parent_call_id: Option<String>,
    pub spawn_mode: SubagentSpawnMode,
    pub isolation: SubagentIsolation,
    /// worktree / remote 时子 Run 实际 workspace；否则 None（同父 workspace）。
    pub child_workspace: Option<String>,
    pub kind: SubagentKind,
    pub description: Option<String>,
    pub task: String,
    pub status: SubagentJobStatus,
    pub created_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub delivered_at_ms: Option<i64>,
}

/// 列表查询过滤。
#[derive(Debug, Clone, Default)]
pub struct SubagentListFilter {
    pub parent_run_id: String,
    pub status: Option<SubagentJobStatus>,
}

/// 列表视图（工具 / UI）。
#[derive(Debug, Clone)]
pub struct SubagentJobView {
    pub child_run_id: String,
    pub description: String,
    pub kind: SubagentKind,
    pub spawn_mode: SubagentSpawnMode,
    pub status: SubagentJobStatus,
    pub created_at_ms: i64,
    pub finished_at_ms: Option<i64>,
}

impl From<AgentSpawnEdge> for SubagentJobView {
    fn from(e: AgentSpawnEdge) -> Self {
        Self {
            child_run_id: e.child_run_id,
            description: e.description.unwrap_or_else(|| e.task.clone()),
            kind: e.kind,
            spawn_mode: e.spawn_mode,
            status: e.status,
            created_at_ms: e.created_at_ms,
            finished_at_ms: e.finished_at_ms,
        }
    }
}

/// 旧版请求；保留供测试与 `From` 转换。
#[derive(Debug, Clone)]
pub struct SubagentRequest {
    pub task: String,
    pub kind: SubagentKind,
    pub max_turns: Option<u32>,
    pub preset: Option<String>,
}

/// 子 Run 终结后的结果。
#[derive(Debug, Clone)]
pub struct SubagentOutcome {
    pub child_run_id: String,
    pub status: RunStatus,
    /// 子 Run 最后一条 assistant 文本（Completed），或失败 / 取消原因；async 启动时可为空。
    pub summary: String,
    pub spawn_mode: SubagentSpawnMode,
}

/// **Port**：子 agent 全生命周期；由 runtime 实现并注入 `RunContext`。
#[async_trait]
pub trait SubagentService: Send + Sync {
    /// `builtin:subagent`：创建并阻塞等待。
    async fn spawn_sync(&self, req: SubagentSpawnRequest) -> AgentResult<SubagentOutcome>;

    /// `builtin:async_subagent`：创建后立即返回。
    async fn spawn_async(&self, req: SubagentSpawnRequest) -> AgentResult<SubagentOutcome>;

    /// `builtin:wait_subagent`：等待 detached 子 Run 终态。
    async fn wait(&self, child_run_id: &str) -> AgentResult<SubagentOutcome>;

    /// `builtin:list_subagents`。
    fn list(&self, filter: SubagentListFilter) -> AgentResult<Vec<SubagentJobView>>;

    /// `builtin:cancel_subagent`。
    async fn cancel(&self, child_run_id: &str) -> AgentResult<()>;

    /// `builtin:suspend_subagent`：在下一 turn 边界挂起子 Run。
    async fn suspend(&self, child_run_id: &str) -> AgentResult<()>;

    /// `builtin:resume_subagent`：恢复已挂起的子 Run。
    async fn resume(&self, child_run_id: &str) -> AgentResult<()>;

    /// `builtin:send_subagent`：向子 Run 注入 steer 消息（下一 turn 生效）。
    async fn send(&self, child_run_id: &str, message: &str) -> AgentResult<()>;

    /// 兼容旧 `SubagentSpawner::spawn_and_wait`。
    async fn spawn_and_wait(&self, req: SubagentRequest) -> AgentResult<SubagentOutcome> {
        self.spawn_sync(req.into()).await
    }
}

/// 工具 spawn 请求；workspace / tools / system / budget 由 runtime 派生。
#[derive(Debug, Clone, Deserialize)]
pub struct SubagentSpawnRequest {
    pub task: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub kind: SubagentKind,
    #[serde(default)]
    pub isolation: SubagentIsolation,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub preset: Option<String>,
    /// Expert persona id (`contributions.experts` / custom); overrides registry active for this sub-agent.
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub context_paths: Vec<String>,
    #[serde(default)]
    pub facts: Vec<SubagentFactInput>,
    /// `sync` = block until summary; `async` = detached (default `sync`).
    #[serde(default)]
    pub mode: SubagentExecutionMode,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SubagentFactInput {
    pub key: String,
    pub value: String,
}

impl SubagentSpawnRequest {
    pub fn validate(&self) -> Result<(), String> {
        if self.task.trim().is_empty() {
            return Err("task must not be empty".into());
        }
        Ok(())
    }

    pub fn preset_name(&self) -> Option<String> {
        self.preset
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    pub fn agent_id(&self) -> Option<String> {
        self.agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    pub fn execution_mode(&self) -> SubagentSpawnMode {
        self.mode.spawn_mode()
    }
}

impl From<SubagentRequest> for SubagentSpawnRequest {
    fn from(r: SubagentRequest) -> Self {
        Self {
            task: r.task,
            description: None,
            kind: r.kind,
            isolation: SubagentIsolation::Handoff,
            max_turns: r.max_turns,
            preset: r.preset,
            agent: None,
            constraints: Vec::new(),
            output: None,
            context_paths: Vec::new(),
            facts: Vec::new(),
            mode: SubagentExecutionMode::Sync,
        }
    }
}

/// 向后兼容别名。
pub trait SubagentSpawner: SubagentService {}

impl<T: SubagentService + ?Sized> SubagentSpawner for T {}

#[async_trait]
pub trait AgentGraphStore: Send + Sync {
    fn upsert_edge(&self, edge: &AgentSpawnEdge) -> AgentResult<()>;
    fn update_status(
        &self,
        child_run_id: &str,
        status: SubagentJobStatus,
        finished_at_ms: Option<i64>,
    ) -> AgentResult<()>;
    fn mark_delivered(&self, child_run_id: &str, delivered_at_ms: i64) -> AgentResult<()>;
    fn get_edge(&self, child_run_id: &str) -> AgentResult<Option<AgentSpawnEdge>>;
    fn list_children(&self, parent_run_id: &str) -> AgentResult<Vec<AgentSpawnEdge>>;
    fn count_active_detached(&self, parent_run_id: &str) -> AgentResult<u32>;
}
