use mens0_core::{EncodePolicy, RecallPolicy};
use serde::{Deserialize, Serialize};

/// 根配置：`mens0d` 启动加载。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRootConfig {
    pub server: ServerSection,
    pub memory: MemorySection,
}

impl Default for MemoryRootConfig {
    fn default() -> Self {
        Self {
            server: ServerSection::default(),
            memory: MemorySection::default(),
        }
    }
}

/// `[server]`：监听与数据目录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerSection {
    /// gRPC/HTTP 监听地址；Phase 1 起生效。
    pub listen: String,
    /// SQLite 与其它本地状态目录。
    pub data_dir: String,
}

impl Default for ServerSection {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1:1940".into(),
            data_dir: "./data".into(),
        }
    }
}

/// `[memory]`：写入门控、recall、巩固、再巩固。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct MemorySection {
    pub allow_inferred: bool,
    pub extract_user_facts: bool,
    pub auto_digest: bool,
    pub verified_threshold: f32,
    pub recall_min_effective_weight: f32,
    pub recall_top_k_semantic: u32,
    pub recall_top_k_episode: u32,
    pub recall_min_score: f32,
    pub decay_half_life_days: f32,
    pub consolidate_min_sessions: u32,
    pub consolidate_interval_hours: u32,
    pub reconsolidation_on_recall: bool,
    pub note_max_bytes: usize,
    /// lexical + 稀疏向量 hybrid recall（默认开，无外部 API）。
    pub recall_hybrid: bool,
    pub recall_hybrid_vector_weight: f32,
    /// `rules` | `http`（可选 LLM/HTTP 裁决 belief；失败回退 rules）。
    pub belief_mode: String,
    /// `belief_mode = http` 时 POST JSON：`{ "new": "...", "candidates": ["..."] }`。
    pub belief_arbitrate_url: String,
    /// 实体图多跳 recall（0 = 关闭）。
    pub graph_recall_hops: u32,
    /// 语义重排后端：OpenAI 兼容 `POST <url>`；空 = 关闭（纯词法，默认）。
    /// 例：`http://127.0.0.1:11434/v1/embeddings`、`https://api.openai.com/v1/embeddings`。
    pub recall_embedding_url: String,
    /// 空 = `text-embedding-3-small`。
    pub recall_embedding_model: String,
    /// Bearer token；本地 Ollama / vLLM 留空。
    pub recall_embedding_api_key: String,
    /// 送进重排的词法候选池大小（必须 ≥ top_k；太小则同义改述进不了池）。
    pub recall_embedding_pool: u32,
    /// conversation extract：`rules` | `http` | `both`。
    pub extract_mode: String,
    /// `extract_mode` 含 http 时 POST JSON：`{ "turns": [{ "role", "content" }] }` → `{ "facts": ["..."] }`。
    pub extract_http_url: String,
}

impl Default for MemorySection {
    fn default() -> Self {
        Self {
            allow_inferred: false,
            extract_user_facts: false,
            auto_digest: true,
            verified_threshold: 0.9,
            recall_min_effective_weight: 0.25,
            recall_top_k_semantic: 8,
            recall_top_k_episode: 4,
            recall_min_score: 0.10,
            decay_half_life_days: 90.0,
            consolidate_min_sessions: 5,
            consolidate_interval_hours: 24,
            reconsolidation_on_recall: true,
            note_max_bytes: 1024,
            recall_hybrid: true,
            recall_hybrid_vector_weight: 0.4,
            belief_mode: "rules".into(),
            belief_arbitrate_url: String::new(),
            graph_recall_hops: 2,
            recall_embedding_url: String::new(),
            recall_embedding_model: String::new(),
            recall_embedding_api_key: String::new(),
            recall_embedding_pool: 32,
            extract_mode: "rules".into(),
            extract_http_url: String::new(),
        }
    }
}

impl MemorySection {
    pub fn encode_policy(&self) -> EncodePolicy {
        EncodePolicy {
            allow_inferred: self.allow_inferred,
            verified_threshold: self.verified_threshold,
            note_max_bytes: self.note_max_bytes,
        }
    }

    pub fn recall_policy(&self) -> RecallPolicy {
        RecallPolicy {
            min_effective_weight: self.recall_min_effective_weight,
            top_k_semantic: self.recall_top_k_semantic.max(1) as usize,
            top_k_episode: self.recall_top_k_episode.max(1) as usize,
            min_score: self.recall_min_score,
            verified_threshold: self.verified_threshold,
            hybrid_recall: self.recall_hybrid,
            hybrid_vector_weight: self.recall_hybrid_vector_weight,
            graph_recall_hops: self.graph_recall_hops,
        }
    }
}
