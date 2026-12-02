//! 内置模型输出上限表（数据见 `data/model-limits/`）。
//!
//! 表源 LiteLLM `model_prices_and_context_window.json`，随 crate 编译进二进制，
//! 与 [`crate::BUILTIN_PRICES_TOML`] 同一套「嵌入数据 + `builtin_*()`」写法。
//!
//! 唯一用途：给请求体的 `max_tokens` 加一道**只降不升**的天花板。用户把
//! `RunBudget.max_output_tokens` 或 `[model.profiles].max_output_tokens_cap` 配到超过
//! 模型真实上限时（例如给 DeepSeek 配 128000），厂商会以 HTTP 400 拒绝，而 400 不在
//! 可重试集合里（见 [`crate::retry`]），整轮直接失败。
//!
//! 查询命中不到可信值（家族前缀 / provider 默认 / 全局兜底 / 上游脏值）时返回 `None`，
//! 调用方保持原值——**宁可漏判，不可误判**。
//!
//! 维护：`node data/model-limits/refresh.mjs` 刷新数据；人工修正一律写进 [`OVERRIDES`]，
//! 不要改生成物。

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;

/// 上游全量表原文；随 crate 编译，解析失败属于构建错误而非运行期状态，因此 panic。
const TABLE_JSON: &str = include_str!("../data/model-limits/model-output-limits.json");

/// 人工覆盖层：优先级最高，用于修正上游滞后与中转站差异。`(模型 id, 输出上限)`。
///
/// 模型 id 写 `provider/model` 或裸 id 都会尝试匹配。
pub const OVERRIDES: &[(&str, u32)] = &[];

/// 上游把 `max_tokens` 同时塞进 `in` / `out` 的脏值阈值（读表时的 `suspect` 标记）。
const SUSPECT_MARK: u8 = 1;

/// 全局兜底：**保守**，宁可少写也不触发 400 / 截断。
const GLOBAL_FALLBACK: u32 = 4096;

/// 同名模型在多个 provider 出现时，原厂值优先于中转 / 聚合商值；顺序即优先级。
const ORIGIN_PROVIDERS: &[&str] = &[
    "openai",
    "anthropic",
    "gemini",
    "xai",
    "mistral",
    "deepseek",
    "dashscope",
    "qwen_ai_platform",
    "moonshot",
    "zai",
    "minimax",
    "cohere",
    "ai21",
    "vertex_ai-language-models",
    "vertex_ai",
    "amazon_nova",
    "meta_llama",
    "groq",
    "cerebras",
    "together_ai",
    "ollama",
];

#[derive(Debug, Clone, Deserialize)]
struct Record {
    #[serde(rename = "in", default)]
    input_tokens: Option<u64>,
    out: u32,
    #[serde(default)]
    reasoning: Option<bool>,
    /// 上游把 `out` 抄成了上下文窗口的脏值标记（全量 3038 条里 551 条）。
    #[serde(default)]
    suspect: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct Table {
    providers: HashMap<String, HashMap<String, Record>>,
}

fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| {
        serde_json::from_str(TABLE_JSON).expect("embedded model-output-limits.json is valid")
    })
}

/// 一次查询的结果。
#[derive(Debug, Clone, PartialEq)]
pub struct ModelLimit {
    /// 查询用的原始 id。
    pub model: String,
    /// 输出上限（token）。
    pub output_tokens: u32,
    /// 上下文窗口（token）；上游缺省为 `None`。
    pub input_tokens: Option<u64>,
    /// 上游标记的推理模型。
    pub reasoning: bool,
    /// 命中的 provider。
    pub provider: Option<String>,
    /// 命中方式：`override` / `exact` / `exact-ambiguous` / `normalized` / `suffix-trim`
    /// / `family-prefix` / `provider-default` / `global-fallback`。
    pub matched_by: &'static str,
    /// false = 值来自猜测（家族前缀 / provider 默认 / 全局兜底）或上游脏值。
    pub confident: bool,
    /// true = 上游把 `out` 抄成了上下文窗口，原值不可采信。
    pub suspect: bool,
    /// 表里实际命中的键。
    pub resolved_from: String,
}

/// 查询模型的输出 / 上下文上限；永不失败，查不到就逐级回退。
pub fn resolve_limit(model_id: &str) -> ModelLimit {
    let id = model_id.trim();
    if id.is_empty() {
        return guessed("", GLOBAL_FALLBACK, "global-fallback");
    }
    let lower = id.to_lowercase();
    let wanted = id
        .split_once('/')
        .map(|(p, _)| p.to_string())
        .filter(|p| !p.is_empty());
    let bare = id.rsplit('/').next().unwrap_or(id);

    let pack = |rec: &Record,
                matched_by: &'static str,
                known: bool,
                hit: String,
                provider: Option<String>| {
        let suspect = rec.suspect == Some(SUSPECT_MARK);
        ModelLimit {
            model: id.to_string(),
            output_tokens: rec.out,
            input_tokens: rec.input_tokens,
            reasoning: rec.reasoning.unwrap_or(false),
            provider: provider.or_else(|| wanted.clone()),
            matched_by,
            confident: known && !suspect,
            suspect,
            resolved_from: hit,
        }
    };

    // 1. 本地覆盖
    if let Some(out) = override_lookup(id).or_else(|| override_lookup(bare)) {
        return ModelLimit {
            model: id.to_string(),
            output_tokens: out,
            input_tokens: None,
            reasoning: false,
            provider: wanted.clone(),
            matched_by: "override",
            confident: true,
            suspect: false,
            resolved_from: id.to_string(),
        };
    }

    let t = table();

    // 2. 精确（带 provider 前缀）
    if let Some(p) = &wanted {
        if let Some(rec) = t.providers.get(p).and_then(|models| models.get(bare)) {
            return pack(rec, "exact", true, format!("{p}/{bare}"), Some(p.clone()));
        }
    }

    // 3. 精确（裸 id，跨 provider 扫描；表的键本身可能是 `provider/model` 形式）
    let mut hits: Vec<(&str, &str, &Record)> = Vec::new();
    for (p, models) in &t.providers {
        if let Some((k, rec)) = models.get_key_value(bare) {
            hits.push((p.as_str(), k.as_str(), rec));
            continue;
        }
        if let Some((k, rec)) = models
            .iter()
            .find(|(m, _)| m.rsplit('/').next() == Some(bare))
        {
            hits.push((p.as_str(), k.as_str(), rec));
        }
    }
    if !hits.is_empty() {
        // 原厂优先 → 路径层级更短（无中转前缀）→ out 更大
        hits.sort_by_key(|(p, k, rec)| {
            (
                origin_rank(p),
                k.matches('/').count(),
                std::cmp::Reverse(rec.out),
            )
        });
        let (p, k, rec) = hits[0];
        let matched_by = if hits.len() == 1 {
            "exact"
        } else {
            "exact-ambiguous"
        };
        return pack(
            rec,
            matched_by,
            true,
            format!("{p}/{k}"),
            Some(p.to_string()),
        );
    }

    // 4. 归一化（小写）
    for (p, models) in &t.providers {
        if let Some((k, rec)) = models.iter().find(|(m, _)| m.to_lowercase() == lower) {
            return pack(rec, "normalized", true, format!("{p}/{k}"), Some(p.clone()));
        }
    }

    // 5. 逐级去后缀（日期 / -latest / -preview ...）
    for cand in suffix_trims(bare) {
        if cand == bare {
            continue;
        }
        for (p, models) in &t.providers {
            if let Some(rec) = models.get(cand) {
                return pack(
                    rec,
                    "suffix-trim",
                    true,
                    format!("{p}/{cand}"),
                    Some(p.clone()),
                );
            }
            let lowered = cand.to_lowercase();
            if let Some((k, rec)) = models.iter().find(|(m, _)| m.to_lowercase() == lowered) {
                return pack(
                    rec,
                    "suffix-trim",
                    true,
                    format!("{p}/{k}"),
                    Some(p.clone()),
                );
            }
        }
    }

    // 6. 家族前缀（最短扩展名优先，避免撞上远期变体）
    if let Some((rec, hit, p)) =
        find_by_prefix(t, bare).or_else(|| find_by_prefix(t, strip_numeric_suffix(bare)))
    {
        return pack(rec, "family-prefix", false, hit, Some(p));
    }

    // 7. provider 默认
    if let Some(p) = &wanted {
        if let Some(out) = provider_default(p) {
            return guessed(id, out, "provider-default").with_provider(p);
        }
    }

    // 8. 全局兜底
    guessed(id, GLOBAL_FALLBACK, "global-fallback")
}

/// 该模型的输出上限天花板；`None` = 表里没有可信值，调用方保持原值。
///
/// 只用于**收紧**：命中可信值也不能把调用方的值抬高。
pub fn output_ceiling(model_id: &str) -> Option<u32> {
    let r = resolve_limit(model_id);
    r.confident.then_some(r.output_tokens)
}

fn guessed(model: &str, out: u32, matched_by: &'static str) -> ModelLimit {
    ModelLimit {
        model: model.to_string(),
        output_tokens: out,
        input_tokens: None,
        reasoning: false,
        provider: None,
        matched_by,
        confident: false,
        suspect: false,
        resolved_from: model.to_string(),
    }
}

impl ModelLimit {
    fn with_provider(mut self, provider: &str) -> Self {
        self.provider = Some(provider.to_string());
        self
    }
}

fn override_lookup(id: &str) -> Option<u32> {
    OVERRIDES
        .iter()
        .find(|(k, _)| *k == id)
        .map(|(_, out)| *out)
}

fn origin_rank(provider: &str) -> usize {
    ORIGIN_PROVIDERS
        .iter()
        .position(|p| *p == provider)
        .unwrap_or(ORIGIN_PROVIDERS.len() + 500)
}

fn provider_default(provider: &str) -> Option<u32> {
    Some(match provider {
        "openai" | "azure" => 16384,
        "ollama" => 4096,
        "anthropic" | "gemini" | "vertex_ai" | "bedrock" | "mistral" | "xai" | "openrouter"
        | "deepseek" | "groq" => 8192,
        _ => return None,
    })
}

/// `gpt-5.4-mini` → `gpt`；不会命中数字后缀时原样返回。
fn strip_numeric_suffix(id: &str) -> &str {
    let bytes = id.as_bytes();
    for i in 0..bytes.len().saturating_sub(1) {
        if bytes[i] == b'-' && bytes[i + 1].is_ascii_digit() {
            return &id[..i];
        }
    }
    id
}

/// `claude-sonnet-4-5-20250929` → `claude-sonnet-4-5` → … → `claude`。
fn suffix_trims(id: &str) -> impl Iterator<Item = &str> {
    let parts: Vec<&str> = id.split('-').collect();
    (1..=parts.len()).rev().map(move |n| {
        let end = parts[..n]
            .iter()
            .map(|p| p.len())
            .sum::<usize>()
            .saturating_add(n - 1);
        &id[..end.min(id.len())]
    })
}

fn find_by_prefix<'a>(t: &'a Table, id: &str) -> Option<(&'a Record, String, String)> {
    let mut cands: Vec<(usize, u32, &Record, String, String)> = Vec::new();
    for (p, models) in &t.providers {
        for (mid, rec) in models {
            let bare = mid.rsplit('/').next().unwrap_or(mid);
            if bare.starts_with(id) {
                cands.push((bare.len(), rec.out, rec, format!("{p}/{mid}"), p.clone()));
            }
        }
    }
    cands.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    cands
        .into_iter()
        .next()
        .map(|(_, _, rec, hit, p)| (rec, hit, p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_table_parses_and_covers_expected_scale() {
        let t = table();
        assert!(t.providers.len() >= 50, "providers = {}", t.providers.len());
        let models: usize = t.providers.values().map(|m| m.len()).sum();
        assert!(models >= 2000, "models = {models}");
    }

    #[test]
    fn exact_hit_reports_provider_and_confidence() {
        let r = resolve_limit("deepseek-chat");
        assert!(r.confident, "{r:?}");
        assert_eq!(r.output_tokens, 8192);
        assert_eq!(r.provider.as_deref(), Some("deepseek"));
    }

    #[test]
    fn provider_prefix_and_bare_id_agree() {
        let with_prefix = resolve_limit("deepseek/deepseek-chat");
        let bare = resolve_limit("deepseek-chat");
        assert_eq!(with_prefix.output_tokens, bare.output_tokens);
    }

    #[test]
    fn date_suffix_falls_back_to_the_snapshot_less_id() {
        let r = resolve_limit("claude-sonnet-4-5-20250929");
        assert!(r.confident, "{r:?}");
        assert!(r.output_tokens >= 64000, "{r:?}");
    }

    #[test]
    fn unknown_model_is_not_confident() {
        let r = resolve_limit("my-gateway/unknown-model-xyz-42");
        assert!(!r.confident, "{r:?}");
        assert!(output_ceiling("my-gateway/unknown-model-xyz-42").is_none());
    }

    #[test]
    fn empty_id_falls_back_without_panicking() {
        let r = resolve_limit("   ");
        assert_eq!(r.matched_by, "global-fallback");
        assert!(!r.confident);
    }

    #[test]
    fn ceiling_is_none_for_guesses_so_callers_keep_their_value() {
        assert!(output_ceiling("").is_none());
        assert!(output_ceiling("totally-made-up-model-name").is_none());
    }

    #[test]
    fn suffix_trims_shrinks_from_the_tail() {
        let got: Vec<&str> = suffix_trims("a-b-c").collect();
        assert_eq!(got, vec!["a-b-c", "a-b", "a"]);
    }

    #[test]
    fn strip_numeric_suffix_only_cuts_before_digits() {
        assert_eq!(strip_numeric_suffix("gpt-5.4-mini"), "gpt");
        assert_eq!(strip_numeric_suffix("claude-opus"), "claude-opus");
    }
}
