use thiserror::Error;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("invalid workspace: {0}")]
    InvalidWorkspace(String),
    #[error("path escapes workspace: {0}")]
    PathEscape(String),
    #[error("tool error: {0}")]
    Tool(String),
    #[error("model error: {0}")]
    Model(String),
    /// 模型调用在重试耗尽后仍失败，且失败类别属于可重试（429 / 5xx / 建连超时）：
    /// Loop 据此决定是否切换到 `[model.routing].fallbacks`。客户端错误码与 `Model` 相同（`model_error`）。
    #[error("model error: {0}")]
    ModelRetryable(String),
    #[error("store error: {0}")]
    Store(String),
    #[error("run not found: {0}")]
    RunNotFound(String),
    #[error("cancelled")]
    Cancelled,
    #[error("budget exceeded: {0}")]
    BudgetExceeded(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
    #[error("{0}")]
    Other(String),
}

pub type AgentResult<T> = Result<T, AgentError>;
