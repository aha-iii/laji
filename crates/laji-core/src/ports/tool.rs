use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::AgentResult;

/// 工具的副作用类别；策略引擎据此决定是否需要审批，避免按工具名硬编码。
///
/// 新工具必须如实声明：把写操作标成 `ReadOnly` 会绕过审批，属于安全缺陷。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolKind {
    /// 只读取 workspace 内容，无任何外部副作用（read_file / grep / glob / list_dir）。
    ReadOnly,
    /// 修改 workspace 内文件（apply_patch / write_file）。
    Write,
    /// 执行任意进程或访问网络，副作用不可静态判断（run_terminal / MCP）。
    Execute,
}

/// OpenAI function / Anthropic tool 的 schema 描述。
#[derive(Debug, Clone)]
pub struct ToolDefinition {
    /// 全局唯一名：`builtin:read_file` 或 `mcp:github:search`。
    pub name: String,
    pub description: String,
    pub parameters_schema: Value,
    pub kind: ToolKind,
}

#[derive(Debug, Clone)]
pub struct ToolInvocationResult {
    pub ok: bool,
    /// 进入 LLM 上下文的内容（可能被截断）。
    pub output: String,
    pub output_bytes: u32,
}

/// **Port**：Agent 工具。Builtin 与 MCP 均实现此 trait，由 `ToolRegistry` 路由。
///
/// 实现约束：
/// - 所有路径参数必须经 `resolve_in_workspace` 校验；
/// - 不在 `invoke` 内做策略判断（由 Loop 统一调用 `PolicyEngine`）；
/// - 参数解析失败返回 `AgentError::Tool`，由 Loop 回灌模型，不终止 Run。
///
/// ## Checkpoint 约定（写类工具）
///
/// `invoke` 签名不携带 Run 信息。Loop 在调用前用
/// [`CURRENT_RUN`](crate::ports::checkpoint::CURRENT_RUN)`.scope(ctx, ...)` 包住整个调用；
/// 写类工具（或其使用的 `laji-edit` PatchSet）通过
/// [`current_run()`](crate::ports::checkpoint::current_run) 取得 `RunContext`：
/// 落盘前把受影响文件的修改前内容 `snapshot` 到 `ctx.checkpoint_id`，成功后
/// `ctx.record_changes(...)`。取不到上下文（测试 / 独立调用）时跳过这两步，写入行为不变。
#[async_trait]
pub trait Tool: Send + Sync {
    fn name(&self) -> &str;
    fn definition(&self) -> ToolDefinition;
    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &std::path::Path,
    ) -> AgentResult<ToolInvocationResult>;

    /// 审批前的效果预览（例如 unified diff），**不得**产生副作用。
    ///
    /// 返回 `None` 表示该工具没有有意义的预览（只读工具、外部 MCP 工具）；
    /// 预览失败也返回 `None` 而不是 Err——预览是给人看的辅助信息，不应阻塞审批流程。
    async fn preview(&self, _arguments_json: &str, _workspace: &std::path::Path) -> Option<String> {
        None
    }
}
