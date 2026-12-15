//! Belief 裁决：规则（默认）与 HTTP（可选 LLM 网关）。

use mens0_contract::{BeliefAction, BeliefRevision, MemoryError, MemoryResult, SemanticEntry};
use mens0_core::revise_belief;
use mens0_ports::BeliefArbitrator;
use serde::Deserialize;

pub struct RuleBeliefArbitrator;

impl BeliefArbitrator for RuleBeliefArbitrator {
    fn arbitrate(
        &self,
        new_content: &str,
        active: &[SemanticEntry],
    ) -> MemoryResult<BeliefRevision> {
        Ok(revise_belief(new_content, active))
    }
}

pub struct HttpBeliefArbitrator {
    url: String,
    /// 惰性构造，理由同 `MemoryEngine::http_client`：`new()` 可能在 async 上下文里被调用，
    /// 此时构造 `reqwest::blocking::Client` 会在 drop 时触发
    /// `Cannot drop a runtime in a context where blocking is not allowed`。
    client: std::sync::OnceLock<reqwest::blocking::Client>,
    fallback: RuleBeliefArbitrator,
}

impl HttpBeliefArbitrator {
    pub fn new(url: String) -> Self {
        Self {
            url,
            client: std::sync::OnceLock::new(),
            fallback: RuleBeliefArbitrator,
        }
    }

    fn client(&self) -> &reqwest::blocking::Client {
        self.client.get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .unwrap_or_default()
        })
    }
}

#[derive(Deserialize)]
struct HttpBeliefResponse {
    action: String,
    existing_id: Option<String>,
    reason: Option<String>,
}

impl BeliefArbitrator for HttpBeliefArbitrator {
    fn arbitrate(
        &self,
        new_content: &str,
        active: &[SemanticEntry],
    ) -> MemoryResult<BeliefRevision> {
        let candidates: Vec<String> = active
            .iter()
            .filter(|e| !e.revoked)
            .map(|e| e.content.clone())
            .collect();
        let body = serde_json::json!({
            "new": new_content,
            "candidates": candidates,
        });
        let resp = match self.client().post(&self.url).json(&body).send() {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(error = %e, "belief http failed; fallback rules");
                return self.fallback.arbitrate(new_content, active);
            }
        };
        if !resp.status().is_success() {
            tracing::warn!(status = %resp.status(), "belief http non-success; fallback rules");
            return self.fallback.arbitrate(new_content, active);
        }
        let parsed: HttpBeliefResponse = match resp.json() {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!(error = %e, "belief http parse failed; fallback rules");
                return self.fallback.arbitrate(new_content, active);
            }
        };
        let action = match parsed.action.to_ascii_lowercase().as_str() {
            "reinforce" => BeliefAction::Reinforce,
            "supersede" => BeliefAction::Supersede,
            "defer" => BeliefAction::Defer,
            "fork" => BeliefAction::Fork,
            _ => {
                return Err(MemoryError(format!(
                    "unknown belief action: {}",
                    parsed.action
                )))
            }
        };
        Ok(BeliefRevision {
            action,
            existing_id: parsed.existing_id,
            reason: parsed.reason.unwrap_or_else(|| "http arbitrator".into()),
        })
    }
}

pub fn belief_from_config(mode: &str, url: &str) -> std::sync::Arc<dyn BeliefArbitrator> {
    use std::sync::Arc;
    if mode.eq_ignore_ascii_case("http") && !url.trim().is_empty() {
        Arc::new(HttpBeliefArbitrator::new(url.trim().to_string()))
    } else {
        Arc::new(RuleBeliefArbitrator)
    }
}
