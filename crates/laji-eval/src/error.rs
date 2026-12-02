//! harness 层错误。Run 内部的模型 / 工具错误不在此：它们进入 `RunResult.error`，不中断评测集。

use std::path::PathBuf;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum EvalError {
    #[error("{path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid fixture {path}: {reason}")]
    Fixture { path: PathBuf, reason: String },
    #[error("invalid replay file {path}: line {line}: {reason}")]
    Replay {
        path: PathBuf,
        line: usize,
        reason: String,
    },
    #[error("replay mismatch at call {call} (message #{position}): expected `{expected}`, got `{actual}`")]
    ReplayMismatch {
        call: u32,
        position: usize,
        expected: String,
        actual: String,
    },
    #[error("replay exhausted: call {call} requested but only {recorded} recorded")]
    ReplayExhausted { call: u32, recorded: usize },
    #[error("report {path}: {reason}")]
    Report { path: PathBuf, reason: String },
    #[error("{0}")]
    Agent(#[from] laji_core::AgentError),
    #[error("{0}")]
    Other(String),
}

pub type EvalResult<T> = Result<T, EvalError>;
