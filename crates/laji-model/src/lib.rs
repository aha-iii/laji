//! # laji-model
//!
//! [`ModelClient`](laji_core::ModelClient) 的 HTTP 适配器。
//!
//! | `provider` | 模块 | 备注 |
//! |------------|------|------|
//! | `openai_compatible` / `openai` | [`openai`] + [`openai_adapter`] | Chat Completions + `tools`，SSE；DeepSeek / Qwen / Groq / Gemini / Ollama / vLLM 走同一 HTTP 适配器，能力差异由 [`ModelConfig::adapter`] 驱动 |
//! | `anthropic` | [`anthropic`] | Messages API + `tool_use`，system/tools 带 `cache_control`；`supports_reasoning` 开启 thinking |
//!
//! ## 可靠性
//!
//! - 建连 / 429 / 5xx 视为可重试（类别由 [`RetryPolicy`] 决定，来源 `[model.routing].retry_on`），
//!   指数退避（[`RETRY_BASE`]，最多 [`MAX_ATTEMPTS`] 次）；4xx（鉴权、请求体错误）不重试。
//! - 重试耗尽后仍属可重试类别的失败返回 `AgentError::ModelRetryable`，Loop 据此切换回退 profile；
//!   其它失败返回 `AgentError::Model`。
//! - 重试只覆盖「拿到流之前」的失败；流中断由 Loop 作为 Run 失败处理，
//!   避免重放已部分输出的 assistant 文本。
//!
//! ## API Key
//!
//! `ModelConfig.api_key_env` 非空 → 只读该变量；否则 `LAJI_API_KEY`，其次
//! 按 `base_url` 推断：`GROQ_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `OPENAI_API_KEY`
//! / `ANTHROPIC_API_KEY`（按 provider）。`api_key_required = false` 且都没有时
//! 不带 Authorization 直接请求（Ollama / vLLM）。key 不写入配置或 SQLite。
//!
//! ## 价格表
//!
//! [`builtin_price_table`] 嵌入 `prices.toml`（USD / 1M token，含采集日期），由 daemon 传给
//! `core::ModelRouter` 计费；profile 可覆盖。
//!
//! ## 模型上限表
//!
//! [`model_limits`] 嵌入 `data/model-limits/model-output-limits.json`（上游 LiteLLM），
//! 给 `max_tokens` 加一道**只降不升**的天花板：预算配过模型真实上限时厂商会 400，
//! 而 400 不重试，整轮直接失败。
//!
//! ## 工具名
//!
//! 内部名带 `:` 命名空间，厂商只接受 `[A-Za-z0-9_-]{1,64}`；两个适配器都经 [`names::WireNames`]
//! 做双向映射，Loop 与 store 始终只见内部名。

mod anthropic;
mod cache_trace;
pub mod desktop_keys;
mod content_parts;
mod content_tool_calls;
pub mod model_limits;
mod names;
mod openai;
mod openai_adapter;
mod qwen_realtime;
mod retry;
pub mod runtime_keys;
mod utf8_stream;

pub use model_limits::{output_ceiling, resolve_limit, ModelLimit};
pub use names::{wire_names_for_config, WireNames};

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use laji_core::{
    AgentError, AgentResult, ChatMessage, ModelClient, ModelConfig, ModelStream, PriceTable,
    RetryClasses, Role, ToolDefinition,
};
use tracing::warn;

pub use retry::{ProviderError, RetryPolicy, MAX_ATTEMPTS, RETRY_BASE};

/// 内置价格表原文；`data_date` 见文件头。
pub const BUILTIN_PRICES_TOML: &str = include_str!("../prices.toml");

/// 解析嵌入的价格表。文件随 crate 编译，解析失败属于构建错误而非运行期状态，因此 panic。
pub fn builtin_price_table() -> PriceTable {
    PriceTable::from_toml_str(BUILTIN_PRICES_TOML).expect("embedded prices.toml is valid")
}

/// 按 `[model.routing].retry_on` 构造模型客户端；daemon 启动时调用一次。
pub fn build_model_client(cfg: &laji_core::ModelSection) -> Arc<dyn ModelClient> {
    let retry = cfg.routing.retry_classes().unwrap_or_default();
    Arc::new(HttpModelClient::with_retry_classes(retry))
}

pub struct HttpModelClient {
    http: reqwest::Client,
    policy: RetryPolicy,
}

impl HttpModelClient {
    /// 默认策略：429 / 5xx / 建连超时均重试。
    pub fn new() -> Self {
        Self::with_retry_policy(RetryPolicy::default())
    }

    /// `[model.routing].retry_on` → 重试与回退共用的失败类别。
    pub fn with_retry_classes(classes: RetryClasses) -> Self {
        Self::with_retry_policy(RetryPolicy::from_classes(classes))
    }

    pub fn with_retry_policy(policy: RetryPolicy) -> Self {
        Self {
            http: reqwest::Client::builder()
                // 网关（如 OpenCode Go）要求客户端以自有 UA 而非通用 SDK 名标识自己。
                .user_agent(concat!("laji-agent/", env!("CARGO_PKG_VERSION")))
                // 首字节等待：模型排队可能较久；流本身不受此限制。
                .connect_timeout(Duration::from_secs(20))
                // SSE 流式响应不能用短总超时：reqwest 的 timeout 覆盖到 body 读完，
                // 长 reasoning / 长输出超过 120s 会在流中途被掐断，报
                // "stream: error decoding response body"；本轮随后被取消，UI 把还在
                // streaming 的工具卡标成 failed（入参显示 {}）。放宽到 30 分钟兜底，
                // 建连超时仍由 connect_timeout(20s) 管；idle 断流保护后续再加。
                .timeout(Duration::from_secs(1800))
                .build()
                .expect("reqwest client with static config"),
            policy,
        }
    }

    /// 解析 API key；`Ok(None)` 只在 `api_key_required = false` 且无 key 时出现。
    fn api_key(config: &ModelConfig) -> AgentResult<Option<String>> {
        // 客户端经 `SetModelKey` 推送的内存 key 优先（daemon 持有）；直连请求没有 profile，
        // 不能去命中空 scope，交给下面的全局回退。
        if !config.profile.trim().is_empty() {
            if let Some(v) = runtime_keys::get(config.profile.trim()) {
                return Ok(Some(v));
            }
        }
        if let Some(key) = desktop_keys::lookup(config) {
            return Ok(Some(key));
        }
        if !config.api_key.trim().is_empty() {
            return Ok(Some(config.api_key.trim().to_string()));
        }
        if !config.api_key_env.trim().is_empty() {
            return match std::env::var(config.api_key_env.trim()) {
                Ok(v) if !v.trim().is_empty() => Ok(Some(v)),
                _ if !config.api_key_required => Ok(None),
                _ => Err(AgentError::Model(format!(
                    "no API key: environment variable {} (profile {:?} api_key_env) is not set",
                    config.api_key_env, config.profile
                ))),
            };
        }
        match Self::vendor_api_key(config) {
            Some(v) => Ok(Some(v)),
            None if !config.api_key_required => Ok(None),
            None => Err(AgentError::Model(Self::missing_key_message(config))),
        }
    }

    fn vendor_api_key(config: &ModelConfig) -> Option<String> {
        if let Some(v) = runtime_keys::global() {
            return Some(v);
        }
        if let Ok(v) = std::env::var("LAJI_API_KEY") {
            if !v.trim().is_empty() {
                return Some(v);
            }
        }
        for var in Self::vendor_key_envs(config) {
            if let Ok(v) = std::env::var(var) {
                if !v.trim().is_empty() {
                    return Some(v);
                }
            }
        }
        None
    }

    fn vendor_key_envs(config: &ModelConfig) -> &'static [&'static str] {
        if config.provider == "anthropic" {
            return &["ANTHROPIC_API_KEY"];
        }
        let base = config.base_url.to_ascii_lowercase();
        if base.contains("groq.com") {
            return &["GROQ_API_KEY"];
        }
        if base.contains("generativelanguage.googleapis.com") {
            return &["GEMINI_API_KEY", "GOOGLE_API_KEY"];
        }
        if base.contains("deepseek.com") {
            return &["DEEPSEEK_API_KEY"];
        }
        if base.contains("maas.aliyuncs.com") || base.contains("dashscope.aliyuncs.com") {
            return &["DASHSCOPE_API_KEY"];
        }
        &["OPENAI_API_KEY"]
    }

    fn missing_key_message(config: &ModelConfig) -> String {
        if config.provider == "anthropic" {
            return "no API key: set LAJI_API_KEY or ANTHROPIC_API_KEY".into();
        }
        let base = config.base_url.to_ascii_lowercase();
        if base.contains("groq.com") {
            return "no API key: set LAJI_API_KEY or GROQ_API_KEY".into();
        }
        if base.contains("generativelanguage.googleapis.com") {
            return "no API key: set LAJI_API_KEY or GEMINI_API_KEY or GOOGLE_API_KEY".into();
        }
        if base.contains("deepseek.com") {
            return "no API key: set NERVE_MODEL_DEEPSEEK, DEEPSEEK_API_KEY, or [[model.profiles]].api_key".into();
        }
        "no API key: set LAJI_API_KEY or OPENAI_API_KEY".into()
    }
}

impl Default for HttpModelClient {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl ModelClient for HttpModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        let key = Self::api_key(config)?;
        // 不支持 function calling 的模型：不发送 tools，模型只能给纯文本回答。
        let tools: &[ToolDefinition] = if config.supports_tools { tools } else { &[] };
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            let result = match config.provider.as_str() {
                "anthropic" => {
                    anthropic::stream(&self.http, key.as_deref(), messages, tools, config).await
                }
                "qwen_realtime" | "openrouter_realtime" => {
                    qwen_realtime::stream(key.as_deref(), messages, tools, config).await
                }
                _ => openai::stream(&self.http, key.as_deref(), messages, tools, config).await,
            };
            match result {
                Ok(s) => return Ok(s),
                Err(e) if self.policy.is_retryable(&e) && attempt < self.policy.max_attempts => {
                    let delay = retry::backoff(attempt, e.retry_after());
                    warn!(attempt, delay_ms = delay.as_millis() as u64, error = %e, model = %config.label(), "model request failed; retrying");
                    tokio::time::sleep(delay).await;
                }
                Err(e) => {
                    let retryable = self.policy.is_retryable(&e);
                    return Err(e.into_agent_error(attempt, retryable));
                }
            }
        }
    }
}

pub(crate) fn role_openai(role: &Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "tool",
    }
}

/// provider 未回传 usage 时的估算：4 字符 ≈ 1 token（与 `laji-context` 的预算口径一致）。
pub(crate) fn estimate_tokens(chars: usize) -> u32 {
    chars.div_ceil(4) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_price_table_loads_with_known_models_and_date() {
        let table = builtin_price_table();
        assert!(!table.data_date.is_empty());
        assert!(table.len() >= 20);
        assert!(table.lookup("gpt-4o-mini").is_some());
        assert!(table.lookup("claude-sonnet-4-5-20250929").is_some());
        assert!(table.lookup("deepseek-chat").is_some());
        assert!(table.lookup("qwen-plus").is_some());
        assert!(table.lookup("llama-3.3-70b-versatile").is_some());
        assert!(table.lookup("gemini-2.0-flash").is_some());
    }

    #[test]
    fn api_key_resolution_prefers_inline_profile_key() {
        let mut cfg = ModelConfig::direct(
            "openai_compatible",
            "deepseek-chat",
            "https://api.deepseek.com/v1",
        );
        cfg.api_key = "sk-inline".into();
        cfg.api_key_env = "NERVE_MODEL_SHOULD_NOT_READ".into();
        assert_eq!(
            HttpModelClient::api_key(&cfg).unwrap().as_deref(),
            Some("sk-inline")
        );
    }

    #[test]
    fn api_key_resolution_honours_profile_env_and_optional_key() {
        let mut cfg = ModelConfig::direct("openai_compatible", "m", "");
        cfg.api_key_env = "NERVE_MODEL_TEST_KEY_UNSET".into();
        assert!(HttpModelClient::api_key(&cfg)
            .unwrap_err()
            .to_string()
            .contains("NERVE_MODEL_TEST_KEY_UNSET"));
        cfg.api_key_required = false;
        assert_eq!(HttpModelClient::api_key(&cfg).unwrap(), None);
        std::env::set_var("NERVE_MODEL_TEST_KEY_SET", "sk-test");
        cfg.api_key_env = "NERVE_MODEL_TEST_KEY_SET".into();
        assert_eq!(
            HttpModelClient::api_key(&cfg).unwrap().as_deref(),
            Some("sk-test")
        );
    }

    #[test]
    fn api_key_resolution_honours_groq_and_gemini_vendor_env() {
        let groq = ModelConfig::direct(
            "openai_compatible",
            "llama-3.3-70b-versatile",
            "https://api.groq.com/openai/v1",
        );
        std::env::remove_var("LAJI_API_KEY");
        std::env::remove_var("GROQ_API_KEY");
        assert!(HttpModelClient::api_key(&groq)
            .unwrap_err()
            .to_string()
            .contains("GROQ_API_KEY"));
        std::env::set_var("GROQ_API_KEY", "gsk-test");
        assert_eq!(
            HttpModelClient::api_key(&groq).unwrap().as_deref(),
            Some("gsk-test")
        );
        std::env::remove_var("GROQ_API_KEY");

        let gemini = ModelConfig::direct(
            "openai_compatible",
            "gemini-2.0-flash",
            "https://generativelanguage.googleapis.com/v1beta/openai",
        );
        std::env::remove_var("GEMINI_API_KEY");
        std::env::remove_var("GOOGLE_API_KEY");
        assert!(HttpModelClient::api_key(&gemini)
            .unwrap_err()
            .to_string()
            .contains("GEMINI_API_KEY"));
        std::env::set_var("GOOGLE_API_KEY", "g-test");
        assert_eq!(
            HttpModelClient::api_key(&gemini).unwrap().as_deref(),
            Some("g-test")
        );
        std::env::remove_var("GOOGLE_API_KEY");
    }
}
