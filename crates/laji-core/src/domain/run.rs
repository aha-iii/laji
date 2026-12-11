//! Run 生命周期与持久化 DTO（不含 SQL）。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::message::ChatMessage;
use crate::domain::tool_surface::ToolSurface;
use crate::ports::model::ModelConfig;
use crate::ports::policy::{ApprovalMode, SandboxPolicy};

/// Run 状态机节点；数值与 protobuf `RunStatus` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(i32)]
pub enum RunStatus {
    Created = 1,
    Executing = 2,
    AwaitingApproval = 3,
    Completed = 4,
    Failed = 5,
    Cancelled = 6,
}

/// 单次 Run 的资源预算；来源 `CreateRunRequest.budget`。
///
/// `serde(default)`：旧版本写入的 `budget_json` 缺字段时按默认值补齐，
/// 避免升级后 `runs list` 因历史行反序列化失败而整体不可用。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RunBudget {
    pub max_tool_calls: u32,
    pub max_output_tokens: u32,
    pub max_wall_seconds: u32,
    /// 模型轮次上限；0 = 不限（只受 `max_tool_calls` / `max_wall_seconds` 约束）。
    /// 不在 gRPC `RunBudget` 中：根 Run 恒为 0，子 agent 由 `[runtime].subagent_max_turns` 赋值。
    pub max_turns: u32,
}

impl Default for RunBudget {
    fn default() -> Self {
        Self {
            max_tool_calls: 500,
            max_output_tokens: 8192,
            max_wall_seconds: 600,
            max_turns: 0,
        }
    }
}

/// Run 的来源；数值与 protobuf `RunKind` 及 SQLite `runs.kind` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum RunKind {
    /// 客户端 `CreateRun` 创建（含 Plan 批准后的续接 Run）。
    #[default]
    Root = 0,
    /// 父 Run 的 `builtin:spawn_subagent` 创建；`parent_run_id` 指向父 Run，不继承其历史。
    Subagent = 1,
}

impl RunKind {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Root),
            1 => Some(Self::Subagent),
            _ => None,
        }
    }
}

/// `builtin:update_todos` 维护的任务项状态；数值与 protobuf `TodoStatus` 对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(i32)]
pub enum TodoStatus {
    Pending = 1,
    InProgress = 2,
    Completed = 3,
    Cancelled = 4,
}

impl TodoStatus {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Pending),
            2 => Some(Self::InProgress),
            3 => Some(Self::Completed),
            4 => Some(Self::Cancelled),
            _ => None,
        }
    }
}

/// 一条 todo；整份列表随每次 `update_todos` 调用被替换，并写入 `runs.todos_json`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoItem {
    pub id: String,
    pub content: String,
    pub status: TodoStatus,
}

/// 持久化的 Run 元数据行（对应 SQLite `runs` 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunRecord {
    pub run_id: String,
    pub workspace_root: PathBuf,
    pub user_prompt: String,
    pub mode: i32,
    pub status: RunStatus,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub budget: RunBudget,
    pub model: ModelConfig,
    /// 多轮会话：本 Run 以该 Run 的消息历史为前缀。`None` = 新会话。
    /// `kind == Subagent` 时指向父 Run，但不继承历史。
    #[serde(default)]
    pub parent_run_id: Option<String>,
    /// 分叉来源：本 Run 是会话根（侧栏一条独立会话），但上下文历史取自该 Run。
    /// 与 `parent_run_id` 的区别：那个是「同一会话的下一轮」，这个是「另一条会话的开端」。
    #[serde(default)]
    pub fork_from_run_id: Option<String>,
    #[serde(default)]
    pub approval_mode: ApprovalMode,
    /// CreateRun 锁定的沙箱策略；旧行缺字段 = 未指定 → 工作区沙箱。
    #[serde(default)]
    pub sandbox_policy: SandboxPolicy,
    #[serde(default)]
    pub kind: RunKind,
    /// 最近一次 `update_todos` 的列表（`runs.todos_json`）；从未调用为空。
    #[serde(default)]
    pub todos: Vec<TodoItem>,
    /// 创建时选用的 capability preset 名；`None` / 空 = 无 preset。
    #[serde(default)]
    pub preset: Option<String>,
    /// 工具面；旧行缺列时默认 Code。
    #[serde(default)]
    pub tool_surface: ToolSurface,
    /// CreateRun `expert` 字段；空 = registry；`none` = 禁用；否则为 expert id。
    #[serde(default)]
    pub expert: String,
    /// 桌面定时任务 id；`None` / 空 = 普通会话。
    #[serde(default)]
    pub schedule_job_id: Option<String>,
}

impl RunStatus {
    /// 终态之后不再产生事件；StreamRun 与自愈逻辑据此判断。
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Created),
            2 => Some(Self::Executing),
            3 => Some(Self::AwaitingApproval),
            4 => Some(Self::Completed),
            5 => Some(Self::Failed),
            6 => Some(Self::Cancelled),
            _ => None,
        }
    }
}

/// 追加式 Run 事件行（对应 SQLite `run_events` 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredRunEvent {
    pub run_id: String,
    pub event_seq: u64,
    pub timestamp_ms: i64,
    pub payload_json: String,
}

/// 供 SessionStore 序列化的消息快照（debug / checkpoint 基础）。
pub type MessageSnapshot = Vec<ChatMessage>;
