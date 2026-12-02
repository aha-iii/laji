//! 可选语义检索：嵌入向量提供方接口与 OpenAI 兼容实现。
//!
//! 默认关闭（`[index].embeddings = false`）。开启后索引阶段为每个块生成向量，
//! 检索时 BM25 与余弦相似度通过 RRF 融合（见 [`crate::search`]）。
//! 向量维度由首次响应决定并随模型名一起落库；换模型即整体重算。

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult};
use serde::Deserialize;

#[async_trait]
pub trait EmbeddingProvider: Send + Sync {
    /// 模型标识；与向量一起持久化，作为缓存键的一部分。
    fn model_id(&self) -> &str;
    /// 批量嵌入；返回与输入等长、同序的向量。实现负责自身的批大小 / 重试策略。
    async fn embed(&self, texts: &[String]) -> AgentResult<Vec<Vec<f32>>>;
}

/// 显式禁用的实现：任何调用都报错，用于测试或作为「配置开启但未提供 provider」的兜底。
pub struct NoopEmbedding;

#[async_trait]
impl EmbeddingProvider for NoopEmbedding {
    fn model_id(&self) -> &str {
        "noop"
    }

    async fn embed(&self, _texts: &[String]) -> AgentResult<Vec<Vec<f32>>> {
        Err(AgentError::Model(
            "embeddings disabled (NoopEmbedding)".into(),
        ))
    }
}

/// `POST {base_url}/embeddings`（OpenAI 及兼容网关）。
///
/// API key 读取顺序与 `laji-model` 一致：`LAJI_API_KEY` → `OPENAI_API_KEY`；
/// 在每次调用时读取，不缓存到结构体，避免进程内长期持有。
pub struct OpenAiCompatibleEmbedding {
    http: reqwest::Client,
    base_url: String,
    model: String,
}

impl OpenAiCompatibleEmbedding {
    /// `base_url` 为空时使用 `https://api.openai.com/v1`。
    pub fn new(base_url: &str, model: &str) -> Self {
        let base = if base_url.trim().is_empty() {
            "https://api.openai.com/v1".to_string()
        } else {
            base_url.trim_end_matches('/').to_string()
        };
        Self {
            http: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(20))
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .expect("reqwest client with static config"),
            base_url: base,
            model: model.to_string(),
        }
    }

    fn api_key() -> AgentResult<String> {
        std::env::var("LAJI_API_KEY")
            .or_else(|_| std::env::var("OPENAI_API_KEY"))
            .map_err(|_| {
                AgentError::Model(
                    "embeddings: no API key (set LAJI_API_KEY or OPENAI_API_KEY)".into(),
                )
            })
    }

    pub fn api_key_available() -> bool {
        Self::api_key().is_ok()
    }
}

#[derive(Deserialize)]
struct EmbeddingsResponse {
    data: Vec<EmbeddingItem>,
}

#[derive(Deserialize)]
struct EmbeddingItem {
    index: usize,
    embedding: Vec<f32>,
}

#[async_trait]
impl EmbeddingProvider for OpenAiCompatibleEmbedding {
    fn model_id(&self) -> &str {
        &self.model
    }

    async fn embed(&self, texts: &[String]) -> AgentResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let key = Self::api_key()?;
        let resp = self
            .http
            .post(format!("{}/embeddings", self.base_url))
            .bearer_auth(key)
            .json(&serde_json::json!({ "model": self.model, "input": texts }))
            .send()
            .await
            .map_err(|e| AgentError::Model(format!("embeddings request: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let body: String = body.chars().take(300).collect();
            return Err(AgentError::Model(format!(
                "embeddings HTTP {status}: {body}"
            )));
        }
        let parsed: EmbeddingsResponse = resp
            .json()
            .await
            .map_err(|e| AgentError::Model(format!("embeddings response: {e}")))?;
        if parsed.data.len() != texts.len() {
            return Err(AgentError::Model(format!(
                "embeddings: expected {} vectors, got {}",
                texts.len(),
                parsed.data.len()
            )));
        }
        let mut out = vec![Vec::new(); texts.len()];
        for item in parsed.data {
            let slot = out.get_mut(item.index).ok_or_else(|| {
                AgentError::Model(format!("embeddings: index {} out of range", item.index))
            })?;
            *slot = normalize(item.embedding);
        }
        Ok(out)
    }
}

/// 单位化后余弦相似度退化为点积；存储前统一处理。
pub fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        for x in &mut v {
            *x /= norm;
        }
    }
    v
}

pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// 按 `[index]` 解析嵌入提供方；`auto` 优先本地 Ollama，否则 OpenAI 兼容（需 key）。
pub fn build_embedding_provider(
    embeddings: bool,
    backend: &str,
    embedding_model: &str,
    embedding_base_url: &str,
    ollama_base_url: &str,
    ollama_model: &str,
    chat_base_url: &str,
    chat_provider: &str,
) -> Option<std::sync::Arc<dyn EmbeddingProvider>> {
    if !embeddings {
        return None;
    }
    let b = backend.trim().to_lowercase();
    if matches!(b.as_str(), "off" | "false" | "none") {
        return None;
    }
    use std::sync::Arc;
    match b.as_str() {
        "ollama" => Some(Arc::new(OllamaEmbedding::new(
            ollama_base_url,
            ollama_model,
        ))),
        "openai_compatible" | "openai" => {
            let base = if embedding_base_url.trim().is_empty() {
                if chat_provider != "anthropic" {
                    chat_base_url.to_string()
                } else {
                    String::new()
                }
            } else {
                embedding_base_url.to_string()
            };
            Some(Arc::new(OpenAiCompatibleEmbedding::new(
                &base,
                embedding_model,
            )))
        }
        "auto" => {
            if OllamaEmbedding::reachable(ollama_base_url) {
                Some(Arc::new(OllamaEmbedding::new(
                    ollama_base_url,
                    ollama_model,
                )))
            } else if OpenAiCompatibleEmbedding::api_key_available() {
                let base = if embedding_base_url.trim().is_empty() {
                    if chat_provider != "anthropic" {
                        chat_base_url.to_string()
                    } else {
                        String::new()
                    }
                } else {
                    embedding_base_url.to_string()
                };
                Some(Arc::new(OpenAiCompatibleEmbedding::new(
                    &base,
                    embedding_model,
                )))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// `POST {base_url}/api/embed`（Ollama）；无 API key，适合本地语义检索。
pub struct OllamaEmbedding {
    http: reqwest::Client,
    base_url: String,
    model: String,
}

impl OllamaEmbedding {
    pub fn new(base_url: &str, model: &str) -> Self {
        Self {
            http: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(3))
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .expect("reqwest client with static config"),
            base_url: base_url.trim_end_matches('/').to_string(),
            model: model.to_string(),
        }
    }

    /// 探测 Ollama 是否在跑（`GET /api/tags`）。
    ///
    /// **必须用独立的单线程 runtime 手动 block_on，不能用 `reqwest::blocking`**：
    /// `reqwest::blocking::Client` 内部自带一个 current-thread runtime，destructor 会在
    /// 它自己的 `Drop` 里等那个 runtime 退出。若调用点恰好位于 tokio 的 async worker
    /// 上（本项目 `build_embedding_provider` 由 async 启动路径调用），drop 就落在
    /// “异步上下文里不允许阻塞”的禁区，直接 panic：
    /// `Cannot drop a runtime in a context where blocking is not allowed`
    /// （tokio 1.53 起把这条从 UB 升级成硬 panic）。
    /// 自建 runtime 时在**这块线程**上 block_on，退出上下文仍是同步的，不触发该检查。
    ///
    /// 超时语义保持原样：连接 + 整体各 2s，探测失败一律 false（= 不可达）。
    pub fn reachable(base_url: &str) -> bool {
        let base = base_url.trim_end_matches('/').to_string();
        let rt = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(_) => return false,
        };
        rt.block_on(async move {
            let client = match reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(2))
                .timeout(std::time::Duration::from_secs(2))
                .build()
            {
                Ok(c) => c,
                Err(_) => return false,
            };
            client
                .get(format!("{base}/api/tags"))
                .send()
                .await
                .map(|r| r.status().is_success())
                .unwrap_or(false)
        })
    }
}

#[derive(Deserialize)]
struct OllamaEmbedResponse {
    #[serde(default)]
    embeddings: Vec<Vec<f32>>,
    #[serde(default)]
    embedding: Vec<f32>,
}

#[async_trait]
impl EmbeddingProvider for OllamaEmbedding {
    fn model_id(&self) -> &str {
        &self.model
    }

    async fn embed(&self, texts: &[String]) -> AgentResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let resp = self
            .http
            .post(format!("{}/api/embed", self.base_url))
            .json(&serde_json::json!({
                "model": self.model,
                "input": texts,
            }))
            .send()
            .await
            .map_err(|e| AgentError::Model(format!("ollama embed request: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let body: String = body.chars().take(300).collect();
            return Err(AgentError::Model(format!(
                "ollama embed HTTP {status}: {body}"
            )));
        }
        let parsed: OllamaEmbedResponse = resp
            .json()
            .await
            .map_err(|e| AgentError::Model(format!("ollama embed response: {e}")))?;
        if !parsed.embeddings.is_empty() {
            if parsed.embeddings.len() != texts.len() {
                return Err(AgentError::Model(format!(
                    "ollama embed: expected {} vectors, got {}",
                    texts.len(),
                    parsed.embeddings.len()
                )));
            }
            return Ok(parsed.embeddings.into_iter().map(normalize).collect());
        }
        if texts.len() == 1 && !parsed.embedding.is_empty() {
            return Ok(vec![normalize(parsed.embedding)]);
        }
        Err(AgentError::Model(
            "ollama embed: empty embeddings in response".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_and_dot() {
        let a = normalize(vec![3.0, 4.0]);
        assert!((a[0] - 0.6).abs() < 1e-6 && (a[1] - 0.8).abs() < 1e-6);
        assert!((dot(&a, &a) - 1.0).abs() < 1e-6);
        assert_eq!(normalize(vec![0.0, 0.0]), vec![0.0, 0.0]);
    }
}
