//! **Port**：Retrieval Plane 可插 backend（代码 / memory recall / web / doc / 插件）。

use std::path::PathBuf;
use std::time::Duration;

use async_trait::async_trait;

use crate::error::AgentResult;

/// 检索命中来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetrievalSource {
    Code,
    Memory,
    Web,
    Doc,
    Plugin,
}

/// 单条检索结果；由 `laji-rag` 融合后映射为 `laji-context::Snippet` 或 memory 段。
#[derive(Debug, Clone)]
pub struct RetrievalHit {
    pub source: RetrievalSource,
    /// 文件路径、`memory://<id>` 或 `https://…`。
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub symbol: Option<String>,
    /// 排序分数；不同 backend / Run 间不可比。
    pub score: f64,
    pub text: String,
}

/// 预检索请求；`texts` 来自 query refine，`user_prompt` 保留原文。
#[derive(Debug, Clone)]
pub struct RetrievalQuery {
    pub workspace: PathBuf,
    /// Store / memory 用的 workspace 键（canonical 路径字符串）。
    pub workspace_id: String,
    pub user_prompt: String,
    pub texts: Vec<String>,
    /// query refine intent，如 `off_repo` / `fix` / `general`。
    pub intent: String,
    pub path_glob: Option<String>,
    pub budget: RetrievalBudget,
}

/// 单 backend 检索预算。
#[derive(Debug, Clone)]
pub struct RetrievalBudget {
    pub max_hits: usize,
    pub max_chars: usize,
    pub timeout: Duration,
}

impl Default for RetrievalBudget {
    fn default() -> Self {
        Self {
            max_hits: 8,
            max_chars: 16_000,
            timeout: Duration::from_secs(3),
        }
    }
}

/// 检索 backend：code index、memory recall、web、doc 或插件贡献。
#[async_trait]
pub trait RetrievalBackend: Send + Sync {
    /// 稳定 id：`code` | `memory` | `web` | `doc` | `plugin:<plugin.id>`.
    fn id(&self) -> &str;

    /// 本 backend 是否应参与此次 retrieve。
    fn supports(&self, query: &RetrievalQuery) -> bool;

    /// 返回按相关度降序的命中；空 = 无结果，非错误。
    async fn retrieve(&self, query: &RetrievalQuery) -> AgentResult<Vec<RetrievalHit>>;
}
