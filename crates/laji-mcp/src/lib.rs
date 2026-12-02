//! # laji-mcp
//!
//! Model Context Protocol 客户端：把外部 MCP server 暴露的工具 / 资源 / prompt 接入 Agent 的
//! [`Tool`](laji_core::Tool) 体系。
//!
//! ## 模块
//!
//! | 模块 | 职责 |
//! |------|------|
//! | [`jsonrpc`] | JSON-RPC 2.0 消息类型与入站分类 |
//! | [`transport`] | 传输抽象 [`McpTransport`] 与字节流实现（stdio / duplex） |
//! | [`http`] | Streamable HTTP 传输：POST + JSON / SSE 响应、`Mcp-Session-Id`、GET 长连接、退避重连 |
//! | [`client`] | 一条传输上的 MCP 会话：握手、`tools/*`、`resources/*`、`prompts/*`、server 请求回应、通知广播 |
//! | [`stdio`] | 子进程传输（stdin/stdout），stderr → tracing |
//! | [`tool`] | `McpTool`（`mcp:<server>:<tool>`）与 `ReadResourceTool`（`mcp:<server>:read_resource`） |
//! | [`hub`] | daemon 用的聚合入口：连接全部 server、发现、`list_changed` 热重载、断连重连、`reload` |
//! | [`workspace`] | workspace 级清单（`<workspace>/.laji/pet-mcp.json`）：解析出 `McpServerConfig`，与全局清单互不合并 |
//!
//! ## 安全边界
//!
//! - MCP server 是独立进程 / 远端服务，**不受** workspace 路径沙箱约束；其工具默认 `ToolKind::Execute`，
//!   走审批。配置 `kind = "read_only"` 或 `trust_annotations = true` 才放宽。`read_resource` 固定只读。
//! - client 不实现 `sampling` / `roots`：server 拿不到模型访问权与工作区列表。
//! - 单条消息 16 MiB 上限、每次调用有超时；server 崩溃只影响它自己的工具（回灌错误），
//!   不影响 daemon 与 builtin 工具。
//! - HTTP bearer token 只从环境变量读取；OAuth token 存 `{data_dir}/mcp-oauth/`（0600），不进日志 / 状态 RPC。
//!
//! ## 依赖方向
//!
//! 仅依赖 `laji-core`；由 `lajid` 在启动时组装进 `ToolRegistry`。

pub mod client;
pub mod http;
pub mod hub;
pub mod jsonrpc;
pub mod oauth;
pub mod provider;
pub mod stdio;
pub mod tool;
pub mod transport;
pub mod workspace;

pub use client::{
    CallResult, ContentBlock, McpClient, McpError, PromptArgument, PromptMessage, PromptResult,
    RemotePrompt, RemoteResource, RemoteResourceTemplate, RemoteTool, ResourceContents,
    ServerCapabilities, ServerInfo, ServerNotification, PROTOCOL_VERSION,
};
pub use http::HttpTransport;
pub use hub::{
    build_tools, McpHub, McpHubEvent, McpSyncReport, ServerState, ServerStatus, STARTUP_TIMEOUT,
};
pub use provider::McpToolProvider;
pub use stdio::StdioServer;
pub use tool::{McpTool, ReadResourceTool};
pub use transport::{McpTransport, StreamTransport};
pub use workspace::{
    load_workspace_mcp, parse_workspace_mcp, workspace_mcp_path, WORKSPACE_MCP_FILE,
};
