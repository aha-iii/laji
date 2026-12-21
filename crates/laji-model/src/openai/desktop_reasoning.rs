//! Desktop-only Chat Completions negotiation, before any stream is opened.
//! Cache compatibility, never infer latency or reasoning usage from HTTP success.
use super::{reasoning_wire_for, ModelConfig, ProviderError, ReasoningWire};
use laji_core::ports::model::DesktopReasoning as Step;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{future::Future, path::PathBuf, time::Duration};

const TTL: Duration = Duration::from_secs(24 * 60 * 60);

pub(super) struct Plan {
    steps: Vec<Step>,
    cache: Option<PathBuf>,
}

fn field(step: Step) -> &'static str {
    match step {
        Step::None | Step::Minimal | Step::Low => "reasoning_effort",
        Step::ThinkingDisabled => "thinking",
        Step::EnableThinkingFalse => "enable_thinking",
        Step::ChatTemplateThinkingFalse => "chat_template_kwargs",
        Step::RouterNone => "reasoning",
    }
}

fn apply(body: &mut Value, step: Step) {
    body[field(step)] = match step {
        Step::None | Step::Minimal | Step::Low => json!(step),
        Step::ThinkingDisabled => json!({"type":"disabled"}),
        Step::EnableThinkingFalse => json!(false),
        Step::ChatTemplateThinkingFalse => json!({"enable_thinking":false}),
        Step::RouterNone => json!({"effort":"none"}),
    };
}

fn is_loopback_base(base: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base) else { return false };
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1" | "[::1]"))
}

fn rejected(err: &ProviderError, step: Step) -> bool {
    let ProviderError::Http { status: 400 | 422, body, .. } = err else { return false };
    let target = field(step);
    let text = body.to_ascii_lowercase();
    if let Ok(data) = serde_json::from_str::<Value>(&text) {
        if let Some(param) = data.pointer("/error/param").and_then(Value::as_str) {
            return param.split('.').next() == Some(target);
        }
    }
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|s| s == target)
        && ["unsupported", "not supported", "invalid", "unknown", "not allowed", "unrecognized",
            "not permitted", "must be", "only supports", "does not support", "unexpected"]
            .iter().any(|word| text.contains(word))
}

impl Plan {
    pub(super) fn new(cfg: &ModelConfig) -> Self {
        let base = if cfg.base_url.is_empty() { "https://api.openai.com/v1" } else { &cfg.base_url };
        let defaults: &[Step] = match reasoning_wire_for(base) {
            ReasoningWire::OpenAi => &[Step::None, Step::Minimal, Step::Low],
            ReasoningWire::DeepSeek => &[Step::ThinkingDisabled],
            ReasoningWire::DashScope => &[Step::EnableThinkingFalse],
            ReasoningWire::OpenRouter => &[Step::RouterNone],
            ReasoningWire::Unknown if is_loopback_base(base) => {
                &[Step::EnableThinkingFalse, Step::ChatTemplateThinkingFalse, Step::None]
            }
            ReasoningWire::Unknown => &[],
        };
        let mut steps = Vec::new();
        for &item in cfg.adapter.desktop_reasoning.as_deref().unwrap_or(defaults) {
            if !steps.contains(&item) { steps.push(item); }
        }
        // Include the effective order to invalidate cached choices on configuration changes.
        let cache = (!steps.is_empty()).then(|| {
            let identity = json!([cfg.provider, cfg.profile, cfg.base_url.trim_end_matches('/'),
                                  cfg.model_id, steps]);
            let digest = Sha256::digest(identity.to_string().as_bytes());
            laji_core::config::data_dir().join("desktop-wire-v1").join(format!("{digest:x}"))
        });
        Self { steps, cache }
    }

    fn start(&self) -> usize {
        let Some(path) = &self.cache else { return 0 };
        let Ok(meta) = path.metadata() else { return 0 };
        if meta.len() != 1 || !meta.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < TTL) {
            return 0;
        }
        std::fs::read(path).ok().and_then(|v| v.first().copied())
            .map(usize::from).filter(|i| *i <= self.steps.len()).unwrap_or(0)
    }

    fn remember(&self, index: usize) {
        let Some(path) = &self.cache else { return };
        if let Some(dir) = path.parent() {
            if std::fs::create_dir_all(dir).is_ok() {
                let _ = std::fs::write(path, [index as u8]);
            }
        }
    }

    pub(super) async fn negotiate<T, F, R>(&self, body: &mut Value, send: F) -> Result<T, ProviderError>
    where
        F: Fn(&Value) -> R,
        R: Future<Output = Result<T, ProviderError>>,
    {
        let start = self.start();
        let mut unsupported = Vec::new();
        for (i, &step) in self.steps.iter().enumerate().skip(start) {
            if unsupported.contains(&field(step)) { continue; }
            apply(body, step);
            match send(body).await {
                Ok(response) => {
                    if i != start { self.remember(i); }
                    return Ok(response);
                }
                Err(err) if rejected(&err, step) => {
                    if let ProviderError::Http { body: reason, .. } = &err {
                        let reason = reason.to_ascii_lowercase();
                        if ["unsupported_parameter", "unknown_parameter", "unknown parameter",
                            "unrecognized request argument", "extra_forbidden"]
                            .iter().any(|marker| reason.contains(marker)) {
                            unsupported.push(field(step));
                        }
                    }
                    tracing::debug!(?step, "desktop reasoning option rejected before streaming");
                    if let Some(map) = body.as_object_mut() { map.remove(field(step)); }
                }
                Err(err) => return Err(err),
            }
        }
        let response = send(body).await?;
        if start != self.steps.len() { self.remember(self.steps.len()); }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, future::ready};

    fn config(base: &str) -> ModelConfig {
        ModelConfig::direct("openai_compatible", "arbitrary-model", base)
    }

    fn reject(status: u16, text: &str) -> ProviderError {
        ProviderError::Http { status, body: text.into(), retry_after: None }
    }

    #[test]
    fn wire_defaults_and_overrides_do_not_depend_on_model_names() {
        for (base, expected) in [
            ("https://api.deepseek.com/v1", json!({"thinking":{"type":"disabled"}})),
            ("https://dashscope.aliyuncs.com/v1", json!({"enable_thinking":false})),
            ("https://openrouter.ai/api/v1", json!({"reasoning":{"effort":"none"}})),
            ("https://opencode.ai/custom/path", json!({"reasoning_effort":"none"})),
            ("https://api.openai.com/v1", json!({"reasoning_effort":"none"})),
        ] {
            let plan = Plan::new(&config(base));
            let mut body = json!({});
            apply(&mut body, plan.steps[0]);
            assert_eq!(body, expected);
        }
        for url in ["https://opencode.ai.invalid/v1","https://example.org/opencode.ai"] {
            let mut cfg = config(url);
            assert!(Plan::new(&cfg).steps.is_empty());
            cfg.adapter.desktop_reasoning = Some(vec![Step::Low, Step::Low, Step::ThinkingDisabled]);
            assert_eq!(Plan::new(&cfg).steps, [Step::Low, Step::ThinkingDisabled]);
        }
        let mut cfg = config("https://api.openai.com");
        let key = Plan::new(&cfg).cache;
        cfg.model_id.push('2');
        assert_ne!(key, Plan::new(&cfg).cache);
        cfg.adapter.desktop_reasoning = Some(vec![]);
        assert!(Plan::new(&cfg).cache.is_none());
    }

    #[tokio::test]
    async fn learns_once_then_recovers_if_wire_changes() {
        let path = std::env::temp_dir().join(format!("laji-wire-test-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let plan = Plan { steps: vec![Step::None, Step::Minimal, Step::Low], cache: Some(path.clone()) };
        let sent = RefCell::new(vec![]);
        let attempt = |b: &Value| {
            sent.borrow_mut().push(b["reasoning_effort"].clone());
            ready(if b["reasoning_effort"] == "low" { Ok(()) }
                  else { Err(reject(422, "invalid reasoning_effort")) })
        };
        for _ in 0..2 {
            plan.negotiate(&mut json!({}), attempt).await.unwrap();
        }
        assert_eq!(*sent.borrow(), vec![json!("none"),json!("minimal"),json!("low"),json!("low")]);
        let mut body = json!({"messages":["hello"]});
        plan.negotiate(&mut body, |b| ready(if b.get("reasoning_effort").is_some() {
            Err(reject(400, "unknown parameter reasoning_effort"))
        } else { Ok(()) })).await.unwrap();
        assert_eq!(body, json!({"messages":["hello"]}));
        assert_eq!(plan.start(), 3);
        std::fs::write(&path, [255]).unwrap();
        assert_eq!(plan.start(), 0);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn no_replay_on_unrelated_errors_and_skip_rejected_field() {
        let plan = Plan { steps: vec![Step::None, Step::Minimal, Step::Low], cache: None };
        for (status, reason) in [(400,"invalid image"),(429,"invalid reasoning_effort"),
            (422,r#"{"error":{"param":"image","message":"invalid reasoning_effort"}}"#)] {
            let count = std::cell::Cell::new(0);
            let result: Result<(),_> = plan.negotiate(&mut json!({}), |_| {
                count.set(count.get()+1);
                ready(Err(reject(status, reason)))
            }).await;
            assert!(result.is_err());
            assert_eq!(count.get(), 1);
        }
        let count = std::cell::Cell::new(0);
        plan.negotiate(&mut json!({}), |b| {
            count.set(count.get()+1);
            ready(if b.get("reasoning_effort").is_some() {
                Err(reject(400, "unknown parameter reasoning_effort"))
            } else { Ok(()) })
        }).await.unwrap();
        assert_eq!(count.get(), 2);
    }
}
