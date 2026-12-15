//! Agent ↔ 模型交互日志的 Run 上下文（tokio task-local）。
//!
//! Loop 在 `execute_run` 入口设置；runtime 的 `LoggingModelClient` 在
//! `chat_stream` 时读取，将会话根 run id 与当前 run id 写入 JSONL。

/// 单次模型调用所属的会话 / Run 标识。
#[derive(Debug, Clone)]
pub struct ModelLogContext {
    /// 同一条 chat 链的根 run id（续聊沿 parent 链解析）。
    pub session_root: String,
    /// 当前 Run id（子 agent 与父 Run 不同，但 `session_root` 相同）。
    pub run_id: String,
}

tokio::task_local! {
    /// 当前 task 内的模型日志上下文；未设置时日志写入 `_orphan.jsonl`。
    pub static MODEL_LOG_CTX: ModelLogContext;
    pub static MODEL_CALL_KIND: &'static str;
}

/// 读取当前 task 的模型日志上下文；Loop 外调用（如 inline complete）返回 `None`。
pub fn current_model_log_context() -> Option<ModelLogContext> {
    MODEL_LOG_CTX.try_with(|c| c.clone()).ok()
}
