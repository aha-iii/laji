//! # laji-protocol
//!
//! gRPC / Protobuf **契约层**：由 `proto/` 生成类型与服务 stub。
//!
//! - **不含** Agent 业务逻辑、SQL、HTTP LLM。
//! - 客户端（CLI）与服务端（daemon）仅依赖本 crate 通信。
//!
//! 修改 IPC 字段时：先改 `proto/laji/agent/v1/*.proto`，再 `cargo build -p laji-protocol`。

pub mod v1 {
    tonic::include_proto!("laji.agent.v1");
}

pub use v1::agent_daemon_client::AgentDaemonClient;
pub use v1::agent_daemon_server::{AgentDaemon, AgentDaemonServer};
pub use v1::agent_session_client::AgentSessionClient;
pub use v1::agent_session_server::{AgentSession, AgentSessionServer};

// 常用 request/response 类型 re-export，便于 handler 层 use。
pub use v1::{
    ApproveToolRequest, ApproveToolResponse, CancelRunRequest, CancelRunResponse,
    CancelToolRequest, CancelToolResponse, CreateRunRequest, GetRunRequest, GetRunResponse,
    GetUserInfoRequest, GetUserInfoResponse, GetVersionRequest, GetVersionResponse,
    ListRunsRequest, ListRunsResponse, ListToolsRequest, ListToolsResponse, McpServerStatus,
    PingRequest, PingResponse, RunEvent, RunSummary, ShutdownRequest, ShutdownResponse,
    StreamRunRequest, ToolInfo,
};
pub use v1::{
    CheckpointSummary, FileChange, FileChangeKind, FilesChanged, ListCheckpointsRequest,
    ListCheckpointsResponse, RestoreCheckpointRequest, RestoreCheckpointResponse,
    RestoreFileStatus, RestoredFile,
};
pub use v1::{
    ConfigEntry, GetConfigRequest, GetConfigResponse, UpdateConfigRequest, UpdateConfigResponse,
};
pub use v1::{
    GetSecurityCatalogRequest, GetSecurityCatalogResponse, ProtectedPathGroup,
    SetSecurityRelaxRequest, SetSecurityRelaxResponse,
};

/// `ListRuns` 未指定 limit 时的默认条数。
pub const DEFAULT_LIST_RUNS_LIMIT: u32 = 20;
/// `ListRuns` 单次返回上限；防止客户端一次拉取整库。
pub const MAX_LIST_RUNS_LIMIT: u32 = 200;

/// 将客户端 limit 收敛到 `[1, MAX_LIST_RUNS_LIMIT]`；0 视为未设置。
pub fn clamp_list_limit(limit: u32) -> u32 {
    if limit == 0 {
        DEFAULT_LIST_RUNS_LIMIT
    } else {
        limit.min(MAX_LIST_RUNS_LIMIT)
    }
}

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// 根 Run 默认工具调用上限（客户端 budget 字段为 0 时使用）。Resume 续跑会再申请一轮同额度。
pub const DEFAULT_MAX_TOOL_CALLS: u32 = 500;

/// 客户端未传 budget 时的默认值（与 PRD §9.2 一致）。
pub fn default_budget() -> v1::RunBudget {
    v1::RunBudget {
        max_tool_calls: DEFAULT_MAX_TOOL_CALLS,
        max_output_tokens: 8192,
        max_wall_seconds: 600,
    }
}

/// 合并 proto budget 与默认值；0 字段视为「未设置」。
pub fn normalize_budget(b: Option<v1::RunBudget>) -> v1::RunBudget {
    let mut budget = b.unwrap_or_else(default_budget);
    if budget.max_tool_calls == 0 {
        budget.max_tool_calls = DEFAULT_MAX_TOOL_CALLS;
    }
    if budget.max_output_tokens == 0 {
        budget.max_output_tokens = 8192;
    }
    if budget.max_wall_seconds == 0 {
        budget.max_wall_seconds = 600;
    }
    budget
}
