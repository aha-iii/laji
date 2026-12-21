//! 模型路由（纯领域逻辑，无 IO）：把 `[model]` 配置解析为 profile 表，为请求选择模型、
//! 给出回退链、为子 agent / 摘要选择便宜模型，并按价格表计算成本。
//!
//! 价格表本体（`prices.toml`）由 `laji-model` 嵌入并在 daemon 启动时传入；本模块只定义
//! 数据结构与查找 / 计费规则，保证 `runtime` 不依赖 `model` crate 也能计费。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::config::{
    ByApprovalModeRouting, ByStageRouting, BySubagentKindRouting, ModelAdapterSection,
    ModelCacheSection, ModelProfile, ModelSection, RetryClasses, RouteMode, RouteTier,
    RoutingSection, LEGACY_PROFILE_NAME,
};
use crate::error::{AgentError, AgentResult};
use crate::ports::model::{ModelAdapterCaps, ModelConfig, TokenUsage};
use crate::ports::policy::ApprovalMode;
use crate::ports::subagent::SubagentKind;

/// 客户端 `ModelSpec.profile = "auto"` 时启用 `[model.routing.by_approval_mode]` 任务路由（G-03）。
/// 不可用作 `[[model.profiles]].name`。
pub const AUTO_PROFILE_NAME: &str = "auto";

/// Run 内 `[model.routing.by_stage]` 阶段；Explore 在首次写/执行类工具成功前（仅模型 profile 路由，不锁工具集）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunModelStage {
    Explore,
    Execute,
}

/// 单个型号的价格，单位 USD / 1M token。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct ModelPrices {
    pub input_per_m: f64,
    pub output_per_m: f64,
    /// prompt cache 命中部分的输入单价；provider 不支持时与 `input_per_m` 相同。
    pub cache_read_per_m: f64,
}

impl ModelPrices {
    /// 微美元。`cache_read_tokens` 已包含在 `input_tokens` 内，按 cache 单价单独计。
    pub fn cost_micros(&self, usage: &TokenUsage) -> u64 {
        if usage.cached {
            return 0;
        }
        let cache = usage.cache_read_tokens.min(usage.input_tokens) as f64;
        let input = usage.input_tokens as f64 - cache;
        let output = usage.output_tokens as f64;
        // price_per_m [USD / 1e6 token] × tokens = USD × 1e-6 × 1e6 = 微美元，无需再乘系数。
        let micros =
            input * self.input_per_m + cache * self.cache_read_per_m + output * self.output_per_m;
        micros.round().max(0.0) as u64
    }
}

/// `prices.toml` 的反序列化结构。
#[derive(Debug, Clone, Default, Deserialize)]
struct PriceFile {
    #[serde(default)]
    data_date: String,
    #[serde(default)]
    models: BTreeMap<String, PriceEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct PriceEntry {
    input: f64,
    output: f64,
    /// 缺省 = 与 input 相同（provider 无 prompt cache 折扣）。
    #[serde(default)]
    cache_read: Option<f64>,
}

/// 内置价格表：`model_id` → 价格。查找先精确匹配，再取最长的前缀匹配键
/// （厂商常在型号后追加日期后缀，如 `claude-sonnet-4-5-20250929`）。
#[derive(Debug, Clone, Default)]
pub struct PriceTable {
    /// 价格数据采集日期（`YYYY-MM-DD`），随表一起展示；空 = 未知。
    pub data_date: String,
    entries: BTreeMap<String, ModelPrices>,
}

impl PriceTable {
    pub fn from_toml_str(text: &str) -> AgentResult<Self> {
        let file: PriceFile =
            toml::from_str(text).map_err(|e| AgentError::Other(format!("prices.toml: {e}")))?;
        let entries = file
            .models
            .into_iter()
            .map(|(k, v)| {
                (
                    k,
                    ModelPrices {
                        input_per_m: v.input,
                        output_per_m: v.output,
                        cache_read_per_m: v.cache_read.unwrap_or(v.input),
                    },
                )
            })
            .collect();
        Ok(Self {
            data_date: file.data_date,
            entries,
        })
    }

    pub fn insert(&mut self, model_id: impl Into<String>, prices: ModelPrices) {
        self.entries.insert(model_id.into(), prices);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn lookup(&self, model_id: &str) -> Option<ModelPrices> {
        if let Some(p) = self.entries.get(model_id) {
            return Some(*p);
        }
        self.entries
            .iter()
            .filter(|(k, _)| model_id.starts_with(k.as_str()))
            .max_by_key(|(k, _)| k.len())
            .map(|(_, p)| *p)
    }
}

/// 请求侧的模型选择（`ModelSpec`）。
#[derive(Debug, Clone, Default)]
pub struct ModelRequest {
    pub profile: String,
    pub provider: String,
    pub model_id: String,
    pub base_url: String,
}

/// 已解析的路由表；daemon 启动时从 `[model]` 构造一次，`RunExecutor` 持有。
#[derive(Debug, Clone)]
pub struct ModelRouter {
    /// 按配置顺序；无 `[[model.profiles]]` 时只含旧 `[model]` 映射出的 `default`。
    profiles: Vec<ModelConfig>,
    /// profile 级价格覆盖。
    price_overrides: BTreeMap<String, ModelPrices>,
    table: PriceTable,
    default_name: String,
    fallbacks: Vec<String>,
    subagent: String,
    summarize: String,
    query_refine: String,
    fallback_after_failures: u32,
    stream_cut_window_secs: u64,
    retry: RetryClasses,
    cache: ModelCacheSection,
    by_approval_mode: ByApprovalModeRouting,
    by_stage: ByStageRouting,
    by_subagent_kind: BySubagentKindRouting,
    route: RoutePolicy,
}

impl Default for ModelRouter {
    /// 与 `ModelSection::default()` 等价的路由：单个 `default` profile、空价格表。测试与 eval 用。
    fn default() -> Self {
        Self::from_section(&ModelSection::default(), PriceTable::default())
            .expect("default model section is valid")
    }
}

/// 规则路由策略快照（`[model.routing] mode/tier/...`）；构造时已经过配置校验。
#[derive(Debug, Clone, PartialEq)]
pub struct RoutePolicy {
    pub mode: RouteMode,
    pub tier: RouteTier,
    pub sticky: bool,
    pub switch_margin: f64,
    pub candidates: Vec<String>,
    pub escalate_input_tokens: u32,
}

impl Default for RoutePolicy {
    fn default() -> Self {
        Self {
            mode: RouteMode::Off,
            tier: RouteTier::Balance,
            sticky: true,
            switch_margin: 8.0,
            candidates: Vec::new(),
            escalate_input_tokens: 0,
        }
    }
}

impl RoutePolicy {
    pub fn from_section(r: &RoutingSection) -> AgentResult<Self> {
        Ok(Self {
            mode: r.route_mode()?,
            tier: r.route_tier()?,
            sticky: r.sticky,
            switch_margin: r.switch_margin,
            candidates: r.candidates.clone(),
            escalate_input_tokens: r.escalate_input_tokens,
        })
    }

    pub fn is_enabled(&self) -> bool {
        self.mode == RouteMode::Rules
    }
}

/// 一次路由决策的输入信号。
///
/// token 估算与图片计数由 runtime 从本轮 messages / hints 汇总；未接线时保持 0 =
/// “未知”，硬过滤与上下文打分均会将未知信号视为中性。
#[derive(Debug, Clone)]
pub struct RouteSignals {
    pub approval_mode: ApprovalMode,
    pub stage: RunModelStage,
    /// 本轮输入估算（含历史）；0 = 未知。
    pub est_input_tokens: u32,
    /// 本轮附带图片数；0 = 无图。
    pub image_count: u32,
    /// 本轮是否提供工具（工具路由必备）。
    pub needs_tools: bool,
    /// 第几次重试（>0 视为需要更强推理）。
    pub retry_index: u32,
    /// 上一轮实际使用的 profile，用于多轮粘性；`None` = 首轮。
    pub prior_profile: Option<String>,
}

impl Default for RouteSignals {
    fn default() -> Self {
        Self {
            approval_mode: ApprovalMode::Ask,
            stage: RunModelStage::Explore,
            est_input_tokens: 0,
            image_count: 0,
            needs_tools: false,
            retry_index: 0,
            prior_profile: None,
        }
    }
}

/// 为什么选了这个模型 —— 必须可解释，日志与 footer 直接展示。
#[derive(Debug, Clone, PartialEq)]
pub enum RouteReason {
    /// 用户手动选定了 profile，路由不参与。
    Manual { profile: String },
    /// 路由未开启，用静态 `by_approval_mode` 查表结果。
    Static { profile: String },
    /// 按档位打分选出。`escalated` 为真时实际按 `intelligence` 档计分。
    Scored {
        tier: RouteTier,
        escalated: bool,
        score: f64,
        filtered: Vec<String>,
    },
    /// 粘性：上一轮模型仍在候选内且领先不足 `switch_margin`。
    Sticky { profile: String },
    /// 无候选（能力/窗口/密钥均不满足），退回静态解析。
    Degraded { filtered: Vec<String> },
}

#[derive(Debug, Clone)]
pub struct RouteDecision {
    pub model: ModelConfig,
    /// 主模型之后的回退链（`routing.fallbacks`）。
    pub fallback_chain: Vec<ModelConfig>,
    pub reason: RouteReason,
}

impl RouteDecision {
    /// 单行摘要，供日志 / 客户端 footer 展示。
    pub fn explain(&self) -> String {
        match &self.reason {
            RouteReason::Manual { profile } => format!("manual {profile}"),
            RouteReason::Static { profile } => format!("static {profile}"),
            RouteReason::Scored {
                tier,
                escalated,
                score,
                filtered,
            } => format!(
                "rules/{}{} {} score={score:.0} filtered={}",
                tier_name(*tier),
                if *escalated { "*" } else { "" },
                self.model.profile,
                filtered.len()
            ),
            RouteReason::Sticky { profile } => format!("sticky {profile}"),
            RouteReason::Degraded { filtered } => format!(
                "degraded {} filtered={}",
                self.model.profile,
                filtered.len()
            ),
        }
    }
}

fn tier_name(tier: RouteTier) -> &'static str {
    match tier {
        RouteTier::Cost => "cost",
        RouteTier::Balance => "balance",
        RouteTier::Intelligence => "intelligence",
    }
}

/// 档位的（能力, 成本）权重，两者之和为 1。
fn tier_weights(tier: RouteTier) -> (f64, f64) {
    match tier {
        RouteTier::Cost => (0.35, 0.65),
        RouteTier::Balance => (0.55, 0.45),
        RouteTier::Intelligence => (0.85, 0.15),
    }
}

/// 能力分 0..100。各档位对“推理支持”的权重不同：cost 档几乎不为它付费，
/// intelligence 档把它当成质量代理。只依赖 `ModelConfig` 的能力声明，
/// 不伪造模型质量排名 —— 声明不实时保留中性分，也不假装知道哪个模型“更聪明”。
fn capability_score(model: &ModelConfig, signals: &RouteSignals, tier: RouteTier) -> f64 {
    let (tool_w, vision_w, ctx_w, reason_w) = match tier {
        RouteTier::Cost => (30.0, 30.0, 35.0, 5.0),
        RouteTier::Balance => (30.0, 30.0, 25.0, 15.0),
        RouteTier::Intelligence => (25.0, 25.0, 25.0, 25.0),
    };
    let mut score = 0.0;
    score += if signals.needs_tools && !model.supports_tools {
        0.0
    } else {
        tool_w
    };
    score += if signals.image_count > 0 && !model.supports_vision {
        0.0
    } else {
        vision_w
    };
    score += match model.max_context_tokens {
        0 => ctx_w * 0.5,
        ctx if signals.est_input_tokens > 0 => {
            let used = signals.est_input_tokens as f64 / ctx as f64;
            ctx_w * (1.0 - used.clamp(0.0, 1.0))
        }
        _ => ctx_w,
    };
    score += if model.supports_reasoning { reason_w } else { 0.0 };
    score
}

/// 硬约束：不满足直接出局，不参与打分。
fn passes_hard_constraints(model: &ModelConfig, signals: &RouteSignals) -> bool {
    if signals.image_count > 0 {
        if !model.supports_vision {
            return false;
        }
        if model.max_images_per_request > 0 && signals.image_count > model.max_images_per_request {
            return false;
        }
    }
    if signals.needs_tools && !model.supports_tools {
        return false;
    }
    // `max_context_tokens = 0` 表示未知，不做排除。
    if signals.est_input_tokens > 0
        && model.max_context_tokens > 0
        && signals.est_input_tokens > model.max_context_tokens
    {
        return false;
    }
    if model.api_key_required && model.api_key.trim().is_empty() && model.api_key_env.trim().is_empty()
    {
        return false;
    }
    true
}

fn profile_to_config(p: &ModelProfile, reasoning_budget_tokens: u32) -> ModelConfig {
    let supports_tools = if p.provider == "cursor" {
        false
    } else {
        p.supports_tools
    };
    ModelConfig {
        provider: p.provider.clone(),
        model_id: p.model_id.clone(),
        base_url: p.base_url.clone(),
        max_output_tokens: 0,
        profile: p.name.clone(),
        api_key: p.api_key.clone(),
        api_key_env: p.api_key_env.clone(),
        api_key_required: p.api_key_required,
        supports_tools,
        supports_reasoning: p.supports_reasoning,
        reasoning_budget_tokens: if p.supports_reasoning {
            reasoning_budget_tokens
        } else {
            0
        },
        max_context_tokens: p.max_context_tokens,
        supports_vision: p.supports_vision,
        max_images_per_request: p.max_images_per_request,
        temperature: p.temperature,
        adapter: resolve_adapter_caps(&p.adapter, &p.name, &p.provider, &p.base_url),
        require_tool_call: false,
        extra_headers: p.extra_headers.clone(),
    }
}

/// 把 TOML `[adapter]` / preset 解析为运行时 caps；**唯一**允许根据网关特征推断 Ollama 预设的位置。
pub fn resolve_adapter_caps(
    section: &ModelAdapterSection,
    profile_name: &str,
    provider: &str,
    base_url: &str,
) -> ModelAdapterCaps {
    let preset = section.preset.trim();
    let mut caps = if preset.eq_ignore_ascii_case("ollama_openai")
        || profile_name.eq_ignore_ascii_case("ollama")
    {
        ModelAdapterCaps::ollama_openai()
    } else if preset.is_empty() || preset.eq_ignore_ascii_case("standard") {
        if provider == "openai_compatible" && is_ollama_gateway(base_url) {
            ModelAdapterCaps::ollama_openai()
        } else {
            ModelAdapterCaps::standard()
        }
    } else {
        ModelAdapterCaps::standard()
    };
    caps.desktop_stream = section.desktop_stream;
    caps.desktop_reasoning = section.desktop_reasoning.clone();
    if let Some(v) = section.promote_content_tool_calls {
        caps.promote_content_tool_calls = v;
    }
    if section.max_output_tokens_cap > 0 {
        caps.max_output_tokens_cap = section.max_output_tokens_cap;
    }
    caps
}

fn is_ollama_gateway(base_url: &str) -> bool {
    let b = base_url.to_ascii_lowercase();
    b.contains("11434") || b.contains("ollama")
}

impl ModelRouter {
    /// 校验并构造。`table` 为内置价格表；profile 内给出任一价格字段即整组覆盖（缺省项按 0 计）。
    pub fn from_section(section: &ModelSection, table: PriceTable) -> AgentResult<Self> {
        section.validate()?;
        let mut profiles = Vec::new();
        let mut price_overrides = BTreeMap::new();
        if section.profiles.is_empty() {
            let legacy = ModelProfile {
                name: LEGACY_PROFILE_NAME.into(),
                provider: section.provider.clone(),
                model_id: section.model_id.clone(),
                base_url: section.base_url.clone(),
                api_key: String::new(),
                api_key_env: String::new(),
                api_key_required: true,
                max_context_tokens: 0,
                supports_tools: true,
                // 旧配置没有能力声明；thinking 只在显式 profile 上开启。
                supports_reasoning: false,
                supports_vision: false,
                max_images_per_request: 0,
                input_price_per_m: None,
                output_price_per_m: None,
                cache_read_price_per_m: None,
                temperature: None,
                adapter: section.adapter.clone(),
                extra_headers: BTreeMap::new(),
            };
            profiles.push(profile_to_config(&legacy, 0));
        } else {
            for p in &section.profiles {
                profiles.push(profile_to_config(p, section.reasoning_budget_tokens));
                if p.input_price_per_m.is_some()
                    || p.output_price_per_m.is_some()
                    || p.cache_read_price_per_m.is_some()
                {
                    let input = p.input_price_per_m.unwrap_or(0.0);
                    price_overrides.insert(
                        p.name.clone(),
                        ModelPrices {
                            input_per_m: input,
                            output_per_m: p.output_price_per_m.unwrap_or(0.0),
                            cache_read_per_m: p.cache_read_price_per_m.unwrap_or(input),
                        },
                    );
                }
            }
        }
        let default_name = if section.routing.default.is_empty() {
            profiles[0].profile.clone()
        } else {
            section.routing.default.clone()
        };
        Ok(Self {
            profiles,
            price_overrides,
            table,
            default_name,
            fallbacks: section.routing.fallbacks.clone(),
            subagent: section.routing.subagent.clone(),
            summarize: section.routing.summarize.clone(),
            query_refine: section.routing.query_refine.clone(),
            fallback_after_failures: section.routing.fallback_after_failures,
            stream_cut_window_secs: section.routing.stream_cut_window_secs,
            retry: section.routing.retry_classes()?,
            cache: section.cache.clone(),
            by_approval_mode: section.routing.by_approval_mode.clone(),
            by_stage: section.routing.by_stage.clone(),
            by_subagent_kind: section.routing.by_subagent_kind.clone(),
            route: RoutePolicy::from_section(&section.routing)?,
        })
    }

    pub fn profiles(&self) -> &[ModelConfig] {
        &self.profiles
    }

    pub fn profile(&self, name: &str) -> Option<&ModelConfig> {
        self.profiles.iter().find(|p| p.profile == name)
    }

    pub fn default_profile(&self) -> &ModelConfig {
        self.profile(&self.default_name)
            .expect("validated: routing.default exists")
    }

    pub fn retry_classes(&self) -> RetryClasses {
        self.retry
    }

    pub fn cache(&self) -> &ModelCacheSection {
        &self.cache
    }

    pub fn price_table(&self) -> &PriceTable {
        &self.table
    }

    /// 连续多少次可重试失败后切换回退；0 = 不回退。
    pub fn fallback_after_failures(&self) -> u32 {
        self.fallback_after_failures
    }

    /// SSE 中途被对端跪断后的重连窗口（秒）；0 = 不重试。
    pub fn stream_cut_window_secs(&self) -> u64 {
        self.stream_cut_window_secs
    }

    /// 请求 → 模型配置。优先级：`profile` > 显式 `provider`/`model_id`（直连）> routing.default。
    /// 只给 provider 或只给 model_id 时，缺的一半取 routing.default 的对应值（保持 CLI `--model` 单独可用）。
    pub fn resolve(&self, req: &ModelRequest) -> AgentResult<ModelConfig> {
        if !req.profile.trim().is_empty() {
            let name = req.profile.trim();
            if name == AUTO_PROFILE_NAME {
                return Err(AgentError::Other(format!(
                    "profile {AUTO_PROFILE_NAME:?} requires resolve_for_run with ApprovalMode"
                )));
            }
            return self
                .profile(name)
                .cloned()
                .ok_or_else(|| AgentError::Other(format!("unknown model profile {name:?}")));
        }
        let provider = req.provider.trim();
        let model_id = req.model_id.trim();
        let default = self.default_profile();
        if provider.is_empty() && model_id.is_empty() {
            return Ok(default.clone());
        }
        // 显式 provider/model_id 恰好等于某个 profile 时归属该 profile（价格与能力声明生效）。
        let provider = if provider.is_empty() {
            default.provider.as_str()
        } else {
            provider
        };
        let model_id = if model_id.is_empty() {
            default.model_id.as_str()
        } else {
            model_id
        };
        if let Some(p) = self.profiles.iter().find(|p| {
            p.provider == provider
                && p.model_id == model_id
                && (req.base_url.trim().is_empty() || p.base_url == req.base_url.trim())
        }) {
            return Ok(p.clone());
        }
        let base_url = if req.base_url.trim().is_empty() && provider == default.provider {
            default.base_url.clone()
        } else {
            req.base_url.trim().to_string()
        };
        let adapter =
            resolve_adapter_caps(&ModelAdapterSection::default(), "", provider, &base_url);
        let mut cfg = ModelConfig::direct(provider, model_id, base_url);
        cfg.adapter = adapter;
        Ok(cfg)
    }

    /// CreateRun 侧模型解析：`profile = "auto"` 时按审批模式查 `[model.routing.by_approval_mode]`，
    /// 否则与 [`Self::resolve`] 相同。
    pub fn resolve_for_run(
        &self,
        req: &ModelRequest,
        approval_mode: ApprovalMode,
    ) -> AgentResult<ModelConfig> {
        if req.profile.trim() == AUTO_PROFILE_NAME {
            let routed = self.profile_for_approval_mode(approval_mode);
            return self.resolve(&ModelRequest {
                profile: routed,
                ..Default::default()
            });
        }
        self.resolve(req)
    }

    /// `[model.routing.by_approval_mode]` → profile 名；未配置时返回 `routing.default`。
    pub fn profile_for_approval_mode(&self, mode: ApprovalMode) -> String {
        let name = match mode {
            ApprovalMode::Ask => &self.by_approval_mode.ask,
            ApprovalMode::Auto => &self.by_approval_mode.auto,
            ApprovalMode::ReadOnly => &self.by_approval_mode.read_only,
            ApprovalMode::Plan => &self.by_approval_mode.plan,
            ApprovalMode::Debug => &self.by_approval_mode.debug,
        };
        if name.trim().is_empty() {
            self.default_name.clone()
        } else {
            name.clone()
        }
    }

    /// `[[model.profiles]]` 解析出的 profile 名列表（含旧配置映射的 `default`）。
    pub fn profile_names(&self) -> Vec<String> {
        self.profiles.iter().map(|p| p.profile.clone()).collect()
    }

    /// `[model.routing.by_approval_mode]` 是否至少配置了一个非空 profile。
    pub fn has_task_routing(&self) -> bool {
        let b = &self.by_approval_mode;
        !b.ask.is_empty()
            || !b.auto.is_empty()
            || !b.read_only.is_empty()
            || !b.plan.is_empty()
            || !b.debug.is_empty()
    }

    /// `[model.routing.by_stage]` 是否至少配置了一个非空 profile。
    pub fn has_stage_routing(&self) -> bool {
        !self.by_stage.explore.is_empty() || !self.by_stage.execute.is_empty()
    }

    /// 规则路由策略（`[model.routing] mode/tier/...`）。
    pub fn route_policy(&self) -> &RoutePolicy {
        &self.route
    }

    /// 每轮路由决策入口。
    ///
    /// 优先级：手动 `profile` > `mode = "rules"` 打分 > 静态 `by_approval_mode` 查表。
    /// 任何路径都不返回不可解析的 profile：无候选时退回静态解析并给出
    /// [`RouteReason::Degraded`]，而不是让 `CreateRun` 报 `unknown model profile`。
    pub fn route_turn(
        &self,
        req: &ModelRequest,
        signals: &RouteSignals,
    ) -> AgentResult<RouteDecision> {
        let requested = req.profile.trim();
        if !requested.is_empty() && requested != AUTO_PROFILE_NAME {
            let model = self.resolve(req)?;
            return Ok(RouteDecision {
                fallback_chain: self.fallback_chain(&model),
                model,
                reason: RouteReason::Manual {
                    profile: requested.to_string(),
                },
            });
        }
        if !self.route.is_enabled() {
            let model = self.resolve_for_run(req, signals.approval_mode)?;
            return Ok(RouteDecision {
                fallback_chain: self.fallback_chain(&model),
                reason: RouteReason::Static {
                    profile: model.profile.clone(),
                },
                model,
            });
        }
        self.route_by_rules(req, signals)
    }

    fn route_by_rules(
        &self,
        req: &ModelRequest,
        signals: &RouteSignals,
    ) -> AgentResult<RouteDecision> {
        let (candidates, filtered) = self.route_candidates(signals);
        if candidates.is_empty() {
            let model = self.resolve_for_run(req, signals.approval_mode)?;
            return Ok(RouteDecision {
                fallback_chain: self.fallback_chain(&model),
                reason: RouteReason::Degraded { filtered },
                model,
            });
        }

        let scores = self.score_candidates(&candidates, signals);
        // 同分保留配置顺序靠前者，使路由结果与配置顺序稳定对应。
        let mut best = 0usize;
        for i in 1..scores.len() {
            if scores[i] > scores[best] {
                best = i;
            }
        }

        let escalated = self.escalated(signals);
        if self.route.sticky {
            if let Some(prior) = signals.prior_profile.as_deref() {
                if let Some(keep) = candidates.iter().position(|m| m.profile == prior) {
                    let lead = scores[best] - scores[keep];
                    if lead < self.route.switch_margin {
                        let model = candidates[keep].clone();
                        return Ok(RouteDecision {
                            fallback_chain: self.fallback_chain(&model),
                            reason: RouteReason::Sticky {
                                profile: model.profile.clone(),
                            },
                            model,
                        });
                    }
                }
            }
        }

        let model = candidates[best].clone();
        Ok(RouteDecision {
            fallback_chain: self.fallback_chain(&model),
            reason: RouteReason::Scored {
                tier: self.route.tier,
                escalated,
                score: scores[best],
                filtered,
            },
            model,
        })
    }

    /// 长输入任务升到 `intelligence` 档：上下文接近吃紧时省钱没有意义。
    fn escalated(&self, signals: &RouteSignals) -> bool {
        self.route.escalate_input_tokens > 0
            && signals.est_input_tokens >= self.route.escalate_input_tokens
    }

    /// 硬过滤：白名单 + 能力/窗口/密钥底线。被排除的 profile 名随决策一起上报。
    fn route_candidates(&self, signals: &RouteSignals) -> (Vec<ModelConfig>, Vec<String>) {
        let mut ok = Vec::new();
        let mut filtered = Vec::new();
        for m in &self.profiles {
            let allowed = self.route.candidates.is_empty()
                || self.route.candidates.iter().any(|c| c == &m.profile);
            if !allowed || !passes_hard_constraints(m, signals) {
                filtered.push(m.profile.clone());
                continue;
            }
            ok.push(m.clone());
        }
        (ok, filtered)
    }

    /// 档位加权后的 0..100 分：能力分 × capability 权重 + 成本分 × cost 权重。
    fn score_candidates(&self, candidates: &[ModelConfig], signals: &RouteSignals) -> Vec<f64> {
        let tier = if self.escalated(signals) {
            RouteTier::Intelligence
        } else {
            self.route.tier
        };
        let (w_cap, w_cost) = tier_weights(tier);
        let cost_scores = self.cost_scores(candidates, signals);
        candidates
            .iter()
            .zip(cost_scores)
            .map(|(m, cost)| capability_score(m, signals, tier) * w_cap + cost * w_cost)
            .collect()
    }

    /// 成本分 0..100（越便宜越高）；无价格信息给 50 中性分。
    fn cost_scores(&self, candidates: &[ModelConfig], signals: &RouteSignals) -> Vec<f64> {
        let input = signals.est_input_tokens.max(1) as f64;
        let output = (input * 0.25).max(512.0);
        let raw: Vec<Option<f64>> = candidates
            .iter()
            .map(|m| {
                self.prices_for(m)
                    .map(|p| (input * p.input_per_m + output * p.output_per_m) / 1_000_000.0)
            })
            .collect();
        let known: Vec<f64> = raw.iter().flatten().copied().collect();
        let min = known.iter().copied().fold(f64::INFINITY, f64::min);
        let max = known.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        raw.into_iter()
            .map(|c| match c {
                None => 50.0,
                Some(v) if max > min => 100.0 * (1.0 - (v - min) / (max - min)),
                Some(_) => 100.0,
            })
            .collect()
    }

    /// 阶段模型：`by_stage` 键为空时沿用 `current`（与 subagent / summarize 相同语义）。
    pub fn stage_model(&self, stage: RunModelStage, current: &ModelConfig) -> ModelConfig {
        let name = match stage {
            RunModelStage::Explore => &self.by_stage.explore,
            RunModelStage::Execute => &self.by_stage.execute,
        };
        self.role_model(name, current)
    }

    /// 供客户端 ListModelProfiles：`default` + 全部 `[[model.profiles]]`。
    pub fn list_profiles(&self) -> Vec<(String, ModelConfig)> {
        self.profiles
            .iter()
            .map(|p| (p.profile.clone(), p.clone()))
            .collect()
    }

    pub fn default_profile_name(&self) -> &str {
        &self.default_name
    }

    /// 从 `current` 出发的回退链：`routing.fallbacks` 中位于 `current.profile` 之后的 profile
    /// （current 不在链中时为整条链），并排除与 current 相同的 profile。
    pub fn fallback_chain(&self, current: &ModelConfig) -> Vec<ModelConfig> {
        let start = self
            .fallbacks
            .iter()
            .position(|f| *f == current.profile)
            .map(|i| i + 1)
            .unwrap_or(0);
        self.fallbacks[start..]
            .iter()
            .filter(|f| **f != current.profile)
            .filter_map(|f| self.profile(f).cloned())
            .collect()
    }

    /// 子 agent 使用的模型：`by_subagent_kind.{kind}` → `routing.subagent` → 父 Run 当前模型。
    pub fn subagent_model(&self, parent: &ModelConfig, kind: SubagentKind) -> ModelConfig {
        let by_kind = match kind {
            SubagentKind::Explore => self.by_subagent_kind.explore.as_str(),
            SubagentKind::General => self.by_subagent_kind.general.as_str(),
        };
        if !by_kind.trim().is_empty() {
            return self.role_model(by_kind, parent);
        }
        if !self.subagent.trim().is_empty() {
            return self.role_model(&self.subagent, parent);
        }
        parent.clone()
    }

    /// 对话压缩摘要使用的模型：`routing.summarize` 或当前 Run 模型。
    pub fn summarize_model(&self, current: &ModelConfig) -> ModelConfig {
        self.role_model(&self.summarize, current)
    }

    /// 用户问题归纳/清洗：`routing.query_refine` 或当前 Run 模型；空 profile 名 = 禁用 LLM 层。
    pub fn query_refine_model(&self, current: &ModelConfig) -> Option<ModelConfig> {
        let name = self.query_refine.trim();
        if name.is_empty() {
            return None;
        }
        Some(self.role_model(name, current))
    }

    fn role_model(&self, name: &str, current: &ModelConfig) -> ModelConfig {
        match self.profile(name) {
            Some(p) if !name.is_empty() => ModelConfig {
                // 输出预算沿用当前 Run 的值，其余全部取角色 profile。
                max_output_tokens: current.max_output_tokens,
                ..p.clone()
            },
            _ => current.clone(),
        }
    }

    /// profile 覆盖 > 内置价格表（按 model_id）；都没有 → `None`（成本计 0）。
    pub fn prices_for(&self, model: &ModelConfig) -> Option<ModelPrices> {
        if let Some(p) = self.price_overrides.get(&model.profile) {
            return Some(*p);
        }
        self.table.lookup(&model.model_id)
    }

    pub fn cost_micros(&self, model: &ModelConfig, usage: &TokenUsage) -> u64 {
        self.prices_for(model)
            .map(|p| p.cost_micros(usage))
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TABLE: &str = r#"
data_date = "2026-09-01"
[models."gpt-4o-mini"]
input = 0.15
output = 0.60
cache_read = 0.075
[models."claude-sonnet-4-5"]
input = 3.0
output = 15.0
cache_read = 0.3
[models."deepseek-chat"]
input = 0.27
output = 1.10
"#;

    fn section(toml_text: &str) -> ModelSection {
        #[derive(Deserialize)]
        struct Wrap {
            model: ModelSection,
        }
        toml::from_str::<Wrap>(toml_text).unwrap().model
    }

    const ROUTE_PROFILES: &str = r#"
[model.routing]
mode = "rules"
tier = "cost"

[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "gpt-4o-mini"
base_url = "https://cheap.example/v1"
api_key_required = false
max_context_tokens = 128000

[[model.profiles]]
name = "strong"
provider = "openai_compatible"
model_id = "claude-sonnet-4-5"
base_url = "https://strong.example/v1"
api_key_required = false
max_context_tokens = 200000
supports_vision = true
supports_reasoning = true
"#;

    fn route_router(toml_text: &str) -> ModelRouter {
        ModelRouter::from_section(
            &section(toml_text),
            PriceTable::from_toml_str(TABLE).unwrap(),
        )
        .unwrap()
    }

    fn auto_request() -> ModelRequest {
        ModelRequest {
            profile: AUTO_PROFILE_NAME.into(),
            ..Default::default()
        }
    }

    #[test]
    fn route_cost_tier_picks_the_cheaper_profile() {
        let r = route_router(ROUTE_PROFILES);
        let d = r
            .route_turn(&auto_request(), &RouteSignals::default())
            .unwrap();
        assert_eq!(d.model.profile, "cheap");
        assert!(matches!(d.reason, RouteReason::Scored { .. }));
    }

    #[test]
    fn route_intelligence_tier_picks_the_capable_profile() {
        let toml = ROUTE_PROFILES.replace("tier = \"cost\"", "tier = \"intelligence\"");
        let r = route_router(&toml);
        let d = r
            .route_turn(&auto_request(), &RouteSignals::default())
            .unwrap();
        assert_eq!(d.model.profile, "strong");
    }

    #[test]
    fn route_escalates_long_input_to_intelligence() {
        let toml = ROUTE_PROFILES.replace(
            "tier = \"cost\"",
            "tier = \"cost\"\nescalate_input_tokens = 1000",
        );
        let r = route_router(&toml);
        let signals = RouteSignals {
            est_input_tokens: 2_000,
            ..Default::default()
        };
        let d = r.route_turn(&auto_request(), &signals).unwrap();
        assert_eq!(d.model.profile, "strong");
        assert!(matches!(
            d.reason,
            RouteReason::Scored {
                escalated: true,
                ..
            }
        ));
    }

    #[test]
    fn route_filters_profiles_without_vision_on_image_turn() {
        let r = route_router(ROUTE_PROFILES);
        let signals = RouteSignals {
            image_count: 1,
            ..Default::default()
        };
        let d = r.route_turn(&auto_request(), &signals).unwrap();
        assert_eq!(d.model.profile, "strong");
        match d.reason {
            RouteReason::Scored { filtered, .. } => assert_eq!(filtered, vec!["cheap".to_string()]),
            other => panic!("expected scored decision, got {other:?}"),
        }
    }

    #[test]
    fn route_keeps_prior_profile_within_switch_margin() {
        let toml = ROUTE_PROFILES.replace(
            "tier = \"cost\"",
            "tier = \"balance\"\nswitch_margin = 100",
        );
        let r = route_router(&toml);
        let signals = RouteSignals {
            prior_profile: Some("strong".into()),
            ..Default::default()
        };
        let d = r.route_turn(&auto_request(), &signals).unwrap();
        assert_eq!(d.model.profile, "strong");
        assert!(matches!(d.reason, RouteReason::Sticky { .. }));
    }

    #[test]
    fn route_degrades_instead_of_failing_when_no_candidate() {
        let toml = ROUTE_PROFILES.replace("supports_vision = true\n", "");
        let r = route_router(&toml);
        let signals = RouteSignals {
            image_count: 1,
            ..Default::default()
        };
        let d = r.route_turn(&auto_request(), &signals).unwrap();
        assert_eq!(d.model.profile, "cheap");
        assert!(matches!(d.reason, RouteReason::Degraded { .. }));
    }

    #[test]
    fn route_off_matches_static_resolution() {
        let toml = ROUTE_PROFILES.replace("mode = \"rules\"", "mode = \"off\"");
        let r = route_router(&toml);
        let d = r
            .route_turn(&auto_request(), &RouteSignals::default())
            .unwrap();
        assert_eq!(d.model.profile, "cheap");
        assert!(matches!(d.reason, RouteReason::Static { .. }));
    }

    #[test]
    fn manual_profile_ignores_rules() {
        let r = route_router(ROUTE_PROFILES);
        let req = ModelRequest {
            profile: "strong".into(),
            ..Default::default()
        };
        let d = r.route_turn(&req, &RouteSignals::default()).unwrap();
        assert_eq!(d.model.profile, "strong");
        assert!(matches!(d.reason, RouteReason::Manual { .. }));
    }

    #[test]
    fn route_policy_rejects_unknown_mode_and_tier() {
        let bad_mode = ROUTE_PROFILES.replace("mode = \"rules\"", "mode = \"smart\"");
        assert!(ModelRouter::from_section(
            &section(&bad_mode),
            PriceTable::from_toml_str(TABLE).unwrap()
        )
        .is_err());

        let bad_tier = ROUTE_PROFILES.replace("tier = \"cost\"", "tier = \"turbo\"");
        assert!(ModelRouter::from_section(
            &section(&bad_tier),
            PriceTable::from_toml_str(TABLE).unwrap()
        )
        .is_err());
    }

    #[test]
    fn desktop_wire_order_is_configurable_per_profile() {
        use crate::ports::model::DesktopReasoning;
        let section: ModelAdapterSection =
            toml::from_str(r#"desktop_reasoning = ["low", "thinking_disabled"]"#).unwrap();
        let caps = resolve_adapter_caps(&section, "custom", "openai_compatible", "https://custom.invalid");
        assert_eq!(caps.desktop_reasoning, Some(vec![DesktopReasoning::Low, DesktopReasoning::ThinkingDisabled]));
        assert!(!caps.disable_thinking);
        assert!(toml::from_str::<ModelAdapterSection>(r#"desktop_reasoning = ["typo"]"#).is_err());
        assert!(toml::from_str::<ModelAdapterSection>("").unwrap().desktop_reasoning.is_none());
    }

    #[test]
    fn resolve_adapter_caps_ollama_preset_and_legacy_gateway() {
        use crate::config::ModelAdapterSection;

        let explicit = resolve_adapter_caps(
            &ModelAdapterSection {
                preset: "ollama_openai".into(),
                ..Default::default()
            },
            "main",
            "openai_compatible",
            "",
        );
        assert!(explicit.promote_content_tool_calls);
        assert_eq!(explicit.max_output_tokens_cap, 2048);

        let legacy = resolve_adapter_caps(
            &ModelAdapterSection::default(),
            "default",
            "openai_compatible",
            "http://127.0.0.1:11434/v1",
        );
        assert!(legacy.promote_content_tool_calls);

        let cloud = resolve_adapter_caps(
            &ModelAdapterSection::default(),
            "main",
            "openai_compatible",
            "https://api.groq.com/openai/v1",
        );
        assert!(!cloud.promote_content_tool_calls);
    }

    #[test]
    fn legacy_single_model_maps_to_default_profile() {
        let s = section("[model]\nprovider = \"anthropic\"\nmodel_id = \"claude-sonnet-4-5\"\n");
        let r = ModelRouter::from_section(&s, PriceTable::from_toml_str(TABLE).unwrap()).unwrap();
        let d = r.default_profile();
        assert_eq!(d.profile, LEGACY_PROFILE_NAME);
        assert_eq!(d.provider, "anthropic");
        assert!(r.fallback_chain(d).is_empty());
        let resolved = r.resolve(&ModelRequest::default()).unwrap();
        assert_eq!(resolved, *d);
        // 只给 model_id：provider 沿用默认。
        let m = r
            .resolve(&ModelRequest {
                model_id: "claude-opus-4".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(m.provider, "anthropic");
        assert_eq!(m.model_id, "claude-opus-4");
        assert!(m.profile.is_empty());
    }

    #[test]
    fn profiles_routing_and_fallback_chain() {
        let s = section(
            r#"
[model]
reasoning_budget_tokens = 2048
[[model.profiles]]
name = "main"
provider = "anthropic"
model_id = "claude-sonnet-4-5"
supports_reasoning = true
[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "deepseek-chat"
base_url = "https://api.deepseek.com/v1"
api_key_env = "DEEPSEEK_API_KEY"
[[model.profiles]]
name = "local"
provider = "openai_compatible"
model_id = "qwen2.5-coder"
base_url = "http://127.0.0.1:11434/v1"
api_key_required = false
input_price_per_m = 0.0
output_price_per_m = 0.0
[model.routing]
default = "main"
fallbacks = ["cheap", "local"]
subagent = "cheap"
summarize = "local"
retry_on = ["429", "timeout"]
fallback_after_failures = 2
"#,
        );
        let r = ModelRouter::from_section(&s, PriceTable::from_toml_str(TABLE).unwrap()).unwrap();
        let main = r.default_profile().clone();
        assert_eq!(main.reasoning_budget_tokens, 2048);
        assert!(main.supports_reasoning);
        let chain: Vec<_> = r
            .fallback_chain(&main)
            .iter()
            .map(|c| c.profile.clone())
            .collect();
        assert_eq!(chain, vec!["cheap", "local"]);
        let cheap = r.profile("cheap").unwrap().clone();
        let chain: Vec<_> = r
            .fallback_chain(&cheap)
            .iter()
            .map(|c| c.profile.clone())
            .collect();
        assert_eq!(chain, vec!["local"]);
        assert!(r.fallback_chain(r.profile("local").unwrap()).is_empty());
        assert_eq!(r.fallback_after_failures(), 2);
        let rc = r.retry_classes();
        assert!(rc.rate_limit && rc.timeout && !rc.server_error);

        let mut parent = main.clone();
        parent.max_output_tokens = 777;
        let sub = r.subagent_model(&parent, SubagentKind::Explore);
        assert_eq!(sub.profile, "cheap");
        let sub_general = r.subagent_model(&parent, SubagentKind::General);
        assert_eq!(sub_general.profile, "cheap");
        assert_eq!(sub.max_output_tokens, 777);

        let s2 = section(
            r#"
[[model.profiles]]
name = "main"
provider = "anthropic"
model_id = "claude-sonnet-4-5"
[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "deepseek-chat"
[model.routing]
default = "main"
subagent = "cheap"
[model.routing.by_subagent_kind]
explore = "cheap"
general = "main"
"#,
        );
        let r2 = ModelRouter::from_section(&s2, PriceTable::default()).unwrap();
        let parent = r2.default_profile().clone();
        assert_eq!(
            r2.subagent_model(&parent, SubagentKind::Explore).profile,
            "cheap"
        );
        assert_eq!(
            r2.subagent_model(&parent, SubagentKind::General).profile,
            "main"
        );
        assert_eq!(sub.api_key_env, "DEEPSEEK_API_KEY");
        assert_eq!(r.summarize_model(&parent).profile, "local");
        assert!(!r.profile("local").unwrap().api_key_required);

        // 请求侧：profile 名 > 显式 provider/model_id 命中 profile > 直连。
        assert_eq!(
            r.resolve(&ModelRequest {
                profile: "cheap".into(),
                ..Default::default()
            })
            .unwrap()
            .profile,
            "cheap"
        );
        assert_eq!(
            r.resolve(&ModelRequest {
                provider: "openai_compatible".into(),
                model_id: "deepseek-chat".into(),
                ..Default::default()
            })
            .unwrap()
            .profile,
            "cheap"
        );
        let direct = r
            .resolve(&ModelRequest {
                provider: "openai_compatible".into(),
                model_id: "gpt-4o-mini".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(direct.profile.is_empty());
        assert!(r
            .resolve(&ModelRequest {
                profile: "nope".into(),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn stage_model_routes_explore_and_execute() {
        let s = section(
            r#"
[[model.profiles]]
name = "main"
provider = "anthropic"
model_id = "claude-sonnet-4-5"
[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "deepseek-chat"
[model.routing]
default = "main"
[model.routing.by_stage]
explore = "cheap"
execute = "main"
"#,
        );
        let r = ModelRouter::from_section(&s, PriceTable::from_toml_str(TABLE).unwrap()).unwrap();
        assert!(r.has_stage_routing());
        let base = r.default_profile().clone();
        assert_eq!(
            r.stage_model(RunModelStage::Explore, &base).profile,
            "cheap"
        );
        assert_eq!(r.stage_model(RunModelStage::Execute, &base).profile, "main");
    }

    #[test]
    fn resolve_for_run_auto_routes_by_approval_mode() {
        let s = section(
            r#"
[[model.profiles]]
name = "main"
provider = "anthropic"
model_id = "claude-sonnet-4-5"
[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "deepseek-chat"
[model.routing]
default = "main"
[model.routing.by_approval_mode]
read_only = "cheap"
plan = "cheap"
"#,
        );
        let r = ModelRouter::from_section(&s, PriceTable::from_toml_str(TABLE).unwrap()).unwrap();
        assert!(r.has_task_routing());
        let cheap = r
            .resolve_for_run(
                &ModelRequest {
                    profile: AUTO_PROFILE_NAME.into(),
                    ..Default::default()
                },
                ApprovalMode::ReadOnly,
            )
            .unwrap();
        assert_eq!(cheap.profile, "cheap");
        let main = r
            .resolve_for_run(
                &ModelRequest {
                    profile: AUTO_PROFILE_NAME.into(),
                    ..Default::default()
                },
                ApprovalMode::Auto,
            )
            .unwrap();
        assert_eq!(main.profile, "main");
        assert!(r
            .resolve(&ModelRequest {
                profile: AUTO_PROFILE_NAME.into(),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn validation_rejects_reserved_auto_profile_name() {
        let bad =
            section("[[model.profiles]]\nname = \"auto\"\nprovider = \"x\"\nmodel_id = \"y\"\n");
        assert!(bad.validate().unwrap_err().to_string().contains("reserved"));
    }

    #[test]
    fn validation_rejects_unknown_routing_targets_and_bad_retry_classes() {
        let bad = section("[[model.profiles]]\nname = \"a\"\nprovider = \"x\"\nmodel_id = \"y\"\n[model.routing]\ndefault = \"b\"\n");
        assert!(bad
            .validate()
            .unwrap_err()
            .to_string()
            .contains("unknown profile"));
        let bad = section("[model.routing]\nretry_on = [\"418\"]\n");
        assert!(bad.validate().unwrap_err().to_string().contains("retry_on"));
        let dup = section("[[model.profiles]]\nname = \"a\"\nprovider = \"x\"\nmodel_id = \"y\"\n[[model.profiles]]\nname = \"a\"\nprovider = \"x\"\nmodel_id = \"z\"\n");
        assert!(dup
            .validate()
            .unwrap_err()
            .to_string()
            .contains("duplicate"));
        // 旧配置下 routing 可引用 default。
        let ok = section("[model.routing]\nfallbacks = [\"default\"]\n");
        ok.validate().unwrap();
    }

    #[test]
    fn prices_lookup_prefix_and_cost_with_cache_read() {
        let table = PriceTable::from_toml_str(TABLE).unwrap();
        assert_eq!(table.data_date, "2026-09-01");
        let p = table.lookup("claude-sonnet-4-5-20250929").unwrap();
        assert_eq!(p.input_per_m, 3.0);
        assert!(table.lookup("unknown-model").is_none());
        // deepseek 未给 cache_read → 与 input 相同。
        assert_eq!(
            table.lookup("deepseek-chat").unwrap().cache_read_per_m,
            0.27
        );

        let usage = TokenUsage {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_tokens: 500_000,
            ..Default::default()
        };
        // 50 万普通输入 × 3.0 + 50 万缓存 × 0.3 + 10 万输出 × 15 = 1.5 + 0.15 + 1.5 USD。
        assert_eq!(p.cost_micros(&usage), 3_150_000);
        let cached = TokenUsage {
            cached: true,
            ..usage.clone()
        };
        assert_eq!(p.cost_micros(&cached), 0);

        let s = section(
            "[[model.profiles]]\nname = \"m\"\nprovider = \"anthropic\"\nmodel_id = \"claude-sonnet-4-5\"\ninput_price_per_m = 1.0\noutput_price_per_m = 2.0\n",
        );
        let r = ModelRouter::from_section(&s, table).unwrap();
        let m = r.default_profile();
        let ov = r.prices_for(m).unwrap();
        assert_eq!(
            (ov.input_per_m, ov.output_per_m, ov.cache_read_per_m),
            (1.0, 2.0, 1.0)
        );
        assert_eq!(
            r.cost_micros(
                m,
                &TokenUsage {
                    input_tokens: 10,
                    output_tokens: 5,
                    ..Default::default()
                }
            ),
            20
        );
        assert_eq!(
            r.cost_micros(
                &ModelConfig::direct("x", "unknown", ""),
                &TokenUsage::default()
            ),
            0
        );
    }
}
