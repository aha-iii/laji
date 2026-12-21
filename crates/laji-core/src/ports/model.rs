use std::collections::BTreeMap;
use std::pin::Pin;

use async_trait::async_trait;
use futures::Stream;
use serde::{Deserialize, Serialize};

use crate::domain::message::ChatMessage;
use crate::error::AgentResult;
use crate::ports::tool::ToolDefinition;

/// Token 用量；来自 LLM 响应 usage 或流式终帧。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TokenUsage {
    /// 全部输入 token（含 `cache_read_tokens`）。
    pub input_tokens: u32,
    pub output_tokens: u32,
    /// Subset of output_tokens. Missing counters are different from explicit zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u32>,
    /// 命中 provider prompt cache 的输入 token（Anthropic `cache_read_input_tokens`、
    /// OpenAI `prompt_tokens_details.cached_tokens`）；按 cache_read 单价计费。缺失为 0。
    #[serde(default)]
    pub cache_read_tokens: u32,
    /// Distinguishes an explicit zero from a provider that omitted its cache counter.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cache_read_reported: bool,
    /// provider 未回传 usage，数值按字符数估算（4 字符 ≈ 1 token）；仅供统计，不作计费依据。
    #[serde(default)]
    pub estimated: bool,
    /// 响应来自本地响应缓存（`[model.cache]`）：没有发生网络调用，token 与成本计 0。
    #[serde(default)]
    pub cached: bool,
}

/// 归一化后的 tool call（厂商差异在 model adapter 消除）。
#[derive(Debug, Clone)]
pub struct ModelToolCall {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
}

/// 流式 LLM 输出块；Loop 只处理此枚举。
#[derive(Debug, Clone)]
pub enum ModelChunk {
    TextDelta(String),
    /// 模型的推理 / 思考正文（Anthropic `thinking`、OpenAI 兼容 `reasoning_content`）。
    ReasoningDelta(String),
    /// Anthropic extended thinking 块的 `signature_delta`（多轮 `tool_use` 必须回传）。
    ReasoningSignature(String),
    /// Anthropic `redacted_thinking` 块的不透明载荷（多轮 `tool_use` 必须回传）。
    RedactedThinking(String),
    ToolCall(ModelToolCall),
    /// 模型开始落工具调用参数：第一个工具分片已到，参数 JSON 还没生成完。
    ///
    /// 只用于展示收口，不是可执行调用：`write_file` 的参数是整份文件正文，逐 token 生成
    /// 可能持续数十秒；这期间如果没有信号，UI 会一直停在「思考中」，直到参数完整才有
    /// `ToolStarted`。Loop 收到即关闭本轮推理段（见 `ReasoningFinished` 注释），并开始
    /// 发 `ToolArgsStreaming` 让客户端提前立出工具行。
    ///
    /// `tool_name`：厂商在开流时就已给出的工具名；尚未给出时为空。
    ToolCallStreaming {
        tool_name: Option<String>,
        call_id: Option<String>,
    },
    /// 厂商因达到 `max_tokens` 上限而截断本轮输出（OpenAI 兼容 `finish_reason="length"`、
    /// Anthropic `stop_reason="max_tokens"`）。已产出的正文 / 工具参数 JSON **不完整**：
    /// Loop 应保留已产出正文并续写，而不是把这段半截内容当成最终回答收场。
    Truncated,
    Done {
        usage: TokenUsage,
    },
}

/// 适配器在「SSE 连接被对端中途跪断」时给错误打的标记前缀。
///
/// Loop 据此把这一段当「半截」处理（有正文就续写、零输出就重发/换回退 profile），
/// 而不是把整个 Run 判失败。厂商自己报的 error 事件不带这个前缀。
pub const STREAM_CUT_PREFIX: &str = "stream_cut:";

pub type ModelStream = Pin<Box<dyn Stream<Item = AgentResult<ModelChunk>> + Send>>;

/// 模型连接配置；API Key 由 adapter 从 env 读取，不在此 struct 持久化。
///
/// 由 `ModelRouter::resolve` 从 `[[model.profiles]]` 派生（`profile` 非空），或由请求显式
/// provider/model_id 直连构造（`profile` 为空，其余能力字段取默认）。序列化进 `runs.model_json`，
/// 新增字段均带 `serde(default)` 以读取旧记录。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelConfig {
    /// `openai_compatible` | `openai` | `anthropic`。
    pub provider: String,
    pub model_id: String,
    /// 空 = 厂商官方地址；自建网关填完整前缀（不含 `/chat/completions`）。
    #[serde(default)]
    pub base_url: String,
    /// 单次响应输出 token 上限；0 = 厂商默认。Loop 从 `RunBudget.max_output_tokens` 填入。
    #[serde(default)]
    pub max_output_tokens: u32,
    /// 来源 profile 名（`[[model.profiles]].name`）；直连请求为空。用于 usage 归属与回退链定位。
    #[serde(default)]
    pub profile: String,
    /// 内联 key（来源 `[[model.profiles]].api_key`）；非空时优先于 `api_key_env`。
    #[serde(default)]
    pub api_key: String,
    /// 读取 API key 的环境变量名；空 = `LAJI_API_KEY` → 厂商默认变量。
    #[serde(default)]
    pub api_key_env: String,
    /// false = 找不到 key 时不带 Authorization 直接请求（Ollama / vLLM 等本地网关）。
    #[serde(default = "default_true")]
    pub api_key_required: bool,
    /// false = 该模型不支持 function calling：adapter 不发送 `tools`，Loop 只能得到纯文本回答。
    #[serde(default = "default_true")]
    pub supports_tools: bool,
    /// true 且 `reasoning_budget_tokens > 0` 时对 Anthropic 开启 extended thinking
    /// （`thinking = {type: enabled, budget_tokens}`）；OpenAI 兼容侧不发送额外字段。
    #[serde(default)]
    pub supports_reasoning: bool,
    /// Anthropic thinking 预算（token）；0 = 不开启。来源 `[model].reasoning_budget_tokens`。
    #[serde(default)]
    pub reasoning_budget_tokens: u32,
    /// 上下文窗口（token）；0 = 未知。压缩判据经 `laji_context::effective_context_window`
    /// 取保守下界，因此未声明时比例闸仍生效。
    #[serde(default)]
    pub max_context_tokens: u32,
    /// true = provider 支持 Vision 多模态（image content blocks）。
    #[serde(default)]
    pub supports_vision: bool,
    /// 单次请求 image 上限；0 = 使用 `[context.media].max_images`。
    #[serde(default)]
    pub max_images_per_request: u32,
    /// 采样温度；`None` = 不发送（厂商默认）。`Some(0.0)` 且无工具的请求才进入响应缓存。
    #[serde(default)]
    pub temperature: Option<f32>,
    /// 厂商 HTTP 适配层能力；由 `[[model.profiles]].adapter` 或 `[model].adapter` 解析写入。
    #[serde(default)]
    pub adapter: ModelAdapterCaps,
    /// 下一请求 OpenAI `tool_choice = required`（Loop 在 Auto nudge 回灌后设置，不持久化意图）。
    #[serde(default)]
    pub require_tool_call: bool,
    /// 逐条附加到每个 HTTP 请求的 header（`[[model.profiles]].extra_headers`）。
    /// 用于网关强制要求的自定义 header，如 OpenCode Go 的 `x-opencode-session`。
    #[serde(default)]
    pub extra_headers: BTreeMap<String, String>,
}

/// Ordered options for desktop Chat Completions only. Omission is the final fallback.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum DesktopReasoning {
    None,
    Minimal,
    Low,
    ThinkingDisabled,
    EnableThinkingFalse,
    ChatTemplateThinkingFalse,
    RouterNone,
}

/// 模型 HTTP 适配层运行时能力（写入 `ModelConfig`，随 Run 持久化）。
///
/// 来源：`ModelAdapterSection` preset + 显式覆盖，经 `model_routing::resolve_adapter_caps` 解析。
/// Loop 只读 `ModelConfig`，不感知 Ollama 等厂商细节。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ModelAdapterCaps {
    /// Desktop Chat Completions only. None negotiates on explicit rejection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_stream: Option<bool>,
    #[serde(skip)]
    pub desktop_request: bool,
    /// Per-request hint for endpoints with an explicit non-thinking mode.
    #[serde(skip)]
    pub disable_thinking: bool,
    /// None uses the wire default, an empty list opts out of negotiation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_reasoning: Option<Vec<DesktopReasoning>>,
    /// 流结束时把 assistant `content` 中的 JSON 提升为 [`ModelToolCall`]。
    #[serde(default)]
    pub promote_content_tool_calls: bool,
    /// 请求体 `max_tokens` 硬上限；0 = 不额外 cap（仍受 RunBudget.max_output_tokens 约束）。
    #[serde(default)]
    pub max_output_tokens_cap: u32,
}

impl ModelAdapterCaps {
    /// 云厂商 / 标准 OpenAI 兼容网关：无正文 tool call 提升、无额外 cap。
    pub fn standard() -> Self {
        Self::default()
    }

    /// Ollama 等本地 OpenAI 兼容网关：正文 JSON tool call + 默认输出 token 上限。
    pub fn ollama_openai() -> Self {
        Self {
            disable_thinking: false,
            desktop_reasoning: None,
            desktop_stream: None,
            desktop_request: false,
            promote_content_tool_calls: true,
            max_output_tokens_cap: 2048,
        }
    }
}

fn default_true() -> bool {
    true
}

impl ModelConfig {
    /// 直连配置：请求显式给出 provider / model_id 时使用，能力字段取默认（有工具、无推理、需要 key）。
    pub fn direct(
        provider: impl Into<String>,
        model_id: impl Into<String>,
        base_url: impl Into<String>,
    ) -> Self {
        Self {
            provider: provider.into(),
            model_id: model_id.into(),
            base_url: base_url.into(),
            max_output_tokens: 0,
            profile: String::new(),
            api_key: String::new(),
            api_key_env: String::new(),
            api_key_required: true,
            supports_tools: true,
            supports_reasoning: false,
            reasoning_budget_tokens: 0,
            max_context_tokens: 0,
            supports_vision: false,
            max_images_per_request: 0,
            temperature: None,
            adapter: ModelAdapterCaps::standard(),
            require_tool_call: false,
            extra_headers: BTreeMap::new(),
        }
    }

    /// `provider/model_id`，用于日志、CLI 与 `ModelFallback` 事件。
    pub fn label(&self) -> String {
        format!("{}/{}", self.provider, self.model_id)
    }
}

/// **Port**：LLM 适配器。新增厂商 = 新 impl，不改 runtime loop。
#[async_trait]
pub trait ModelClient: Send + Sync {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        config: &ModelConfig,
    ) -> AgentResult<ModelStream>;
}
