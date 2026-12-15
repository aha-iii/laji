//! 可选语义 embedding 后端：OpenAI 兼容 `POST /v1/embeddings`（OpenAI / Ollama / vLLM 同构）。
//!
//! 存在理由：`mens0-core::embed::sparse_embed` 是 token 哈希装桶，不是语义向量——
//! 「跑测试要用 WSL」与「Java 测试得在 Linux 下执行」在哈希空间里毫无交集。真向量
//! 才能把同义改述召回来（`docs/ARCHITECTURE.md` §2 Embedding 召回）。
//!
//! 三条约束：
//! 1. **默认关闭**：`[memory].recall_embedding_url` 为空 → 引擎不构造后端，召回走原
//!    词法 + 稀疏向量路径，行为与引入本模块前逐字节一致。
//! 2. **失败静默降级**：召回是热路径，embedding 网关挂掉只记 warn 并保留词法结果，
//!    绝不让一次重排失败冒泡成 Run 失败。
//! 3. **client 惰性构造**：理由同 `MemoryEngine::http_client`——`new()` 可能在 async
//!    上下文里被调用，此时构造 `reqwest::blocking::Client` 会在 drop 时 panic。
//!
//! 不落库：本模块只管网络与进程内缓存；跨进程的条目向量在 `entry_embeddings`
//! （迁移 004），由 `RecallFacade` 按 `content_hash` 存取。

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use mens0_config::MemorySection;
use mens0_contract::{MemoryError, MemoryResult};
use mens0_ports::EmbeddingBackend;
use serde::{Deserialize, Serialize};

/// 进程内向量缓存上限；超过即整体清空，避免长跑进程无限增长。
const CACHE_MAX_ENTRIES: usize = 4096;

/// 错误正文截断长度（网关 400 的 HTML 不该灌进日志）。
const ERROR_BODY_CHARS: usize = 200;

pub struct HttpEmbeddingBackend {
    url: String,
    model: String,
    api_key: String,
    client: OnceLock<reqwest::blocking::Client>,
    cache: Mutex<HashMap<u64, Vec<f32>>>,
}

impl HttpEmbeddingBackend {
    pub fn new(url: String, model: String, api_key: String) -> Self {
        Self {
            url,
            model,
            api_key,
            client: OnceLock::new(),
            cache: Mutex::new(HashMap::new()),
        }
    }

    fn client(&self) -> &reqwest::blocking::Client {
        self.client.get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default()
        })
    }

    /// 缓存锁中毒时继续用内部值：召回不该因为别处 panic 过就永久失败。
    fn cache(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Vec<f32>>> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn request(&self, batch: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        let mut req = self.client().post(&self.url).json(&EmbedRequest {
            model: &self.model,
            input: batch,
        });
        if !self.api_key.is_empty() {
            req = req.bearer_auth(&self.api_key);
        }
        let resp = req
            .send()
            .map_err(|e| MemoryError(format!("embedding request failed: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let body: String = resp
                .text()
                .unwrap_or_default()
                .chars()
                .take(ERROR_BODY_CHARS)
                .collect();
            return Err(MemoryError(format!("embedding endpoint {status}: {body}")));
        }
        let parsed: EmbedResponse = resp
            .json()
            .map_err(|e| MemoryError(format!("embedding response decode: {e}")))?;
        let mut items: Vec<(Option<usize>, Vec<f32>)> = parsed
            .data
            .into_iter()
            .map(|item| (item.index, item.embedding))
            .collect();
        // 网关返回顺序不保证与输入一致；全部带 index 时按 index 还原，
        // 否则保持返回顺序（宁可顺序偏差，也不要拿 None 当 0 排错）。
        if items.iter().all(|(i, _)| i.is_some()) {
            items.sort_by_key(|(i, _)| i.unwrap_or(0));
        }
        Ok(items.into_iter().map(|(_, v)| v).collect())
    }
}

impl EmbeddingBackend for HttpEmbeddingBackend {
    fn model(&self) -> &str {
        &self.model
    }

    fn embed(&self, texts: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let mut out: Vec<Option<Vec<f32>>> = vec![None; texts.len()];
        let mut missing: Vec<(usize, u64)> = Vec::new();
        {
            let cache = self.cache();
            for (i, text) in texts.iter().enumerate() {
                let key = content_hash(text);
                match cache.get(&key) {
                    Some(v) => out[i] = Some(v.clone()),
                    None => missing.push((i, key)),
                }
            }
        }
        if missing.is_empty() {
            return Ok(out.into_iter().map(Option::unwrap_or_default).collect());
        }
        let batch: Vec<String> = missing.iter().map(|(i, _)| texts[*i].clone()).collect();
        let vecs = self.request(&batch)?;
        if vecs.len() != batch.len() {
            return Err(MemoryError(format!(
                "embedding endpoint returned {} vectors for {} inputs",
                vecs.len(),
                batch.len()
            )));
        }
        let mut cache = self.cache();
        if cache.len() + vecs.len() > CACHE_MAX_ENTRIES {
            cache.clear();
        }
        for ((i, key), v) in missing.into_iter().zip(vecs) {
            cache.insert(key, v.clone());
            out[i] = Some(v);
        }
        Ok(out.into_iter().map(Option::unwrap_or_default).collect())
    }
}

#[derive(Serialize)]
struct EmbedRequest<'a> {
    model: &'a str,
    input: &'a [String],
}

#[derive(Deserialize)]
struct EmbedResponse {
    data: Vec<EmbedItem>,
}

#[derive(Deserialize)]
struct EmbedItem {
    index: Option<usize>,
    embedding: Vec<f32>,
}

fn content_hash(text: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

/// 由 `[memory]` 配置构造后端；`recall_embedding_url` 为空返回 `None`（关闭）。
///
/// `model` 为空时按 OpenAI 兼容默认填 `text-embedding-3-small`，避免用户只填 URL
/// 就收到 400。
pub fn embedding_from_config(config: &MemorySection) -> Option<Arc<dyn EmbeddingBackend>> {
    let url = config.recall_embedding_url.trim();
    if url.is_empty() {
        return None;
    }
    let model = if config.recall_embedding_model.trim().is_empty() {
        "text-embedding-3-small".to_string()
    } else {
        config.recall_embedding_model.trim().to_string()
    };
    Some(Arc::new(HttpEmbeddingBackend::new(
        url.to_string(),
        model,
        config.recall_embedding_api_key.clone(),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn section(url: &str, model: &str) -> MemorySection {
        MemorySection {
            recall_embedding_url: url.into(),
            recall_embedding_model: model.into(),
            ..MemorySection::default()
        }
    }

    #[test]
    fn empty_url_disables_backend() {
        assert!(embedding_from_config(&section("  ", "m")).is_none());
    }

    #[test]
    fn empty_model_falls_back_to_default() {
        let backend = embedding_from_config(&section("http://127.0.0.1:11434/v1/embeddings", ""));
        assert!(backend.is_some());
    }
}
