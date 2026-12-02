//! Control-plane SyncPlan: org model profiles pulled by `lajid` from
//! `GET /api/v1/sync-plan`. Clients only see a desensitized catalog via gRPC;
//! full provider/base_url/secret_ref stay on the daemon side.

use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::config::{ByApprovalModeRouting, ModelAdapterSection, ModelProfile, ModelSection};
use crate::error::{AgentError, AgentResult};
use crate::model_routing::AUTO_PROFILE_NAME;

/// Profile names that remain on the local `config.toml` and are not replaced by SyncPlan.
/// Includes legacy `composer` and the current Cursor proxy wire name `ling1_0`.
pub const LOCAL_ONLY_PROFILE_NAMES: &[&str] = &["composer", "ling1_0"];

/// JSON payload from control-api `GET /api/v1/sync-plan`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SyncPlan {
    pub version: u32,
    pub org_id: String,
    pub profiles: Vec<SyncPlanProfile>,
    pub default_profile: String,
    pub task_routing: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SyncPlanProfile {
    pub name: String,
    #[serde(default)]
    pub label: String,
    pub provider: String,
    pub model_id: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub secret_ref: String,
    pub enabled: bool,
    #[serde(default)]
    pub routing_json: Value,
    #[serde(default = "default_true")]
    pub supports_tools: bool,
    #[serde(default)]
    pub supports_reasoning: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize, Default)]
struct RoutingJson {
    #[serde(default)]
    default: String,
    #[serde(default)]
    by_approval_mode: ByApprovalModeRouting,
    #[serde(default, rename = "byApprovalMode")]
    by_approval_mode_alt: ByApprovalModeRouting,
}

/// Env vars for daemon SyncPlan pull (see control-api `.env.example`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncPlanEnv {
    pub api_url: String,
    pub daemon_token: String,
    pub org_id: String,
}

impl SyncPlanEnv {
    /// Returns config when all three vars are non-empty; otherwise SyncPlan is disabled.
    pub fn from_process_env() -> Option<Self> {
        let api_url = std::env::var("NERVE_CONTROL_API_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())?;
        let daemon_token = std::env::var("NERVE_DAEMON_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())?;
        let org_id = std::env::var("NERVE_ORG_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())?;
        Some(Self {
            api_url: api_url.trim_end_matches('/').to_string(),
            daemon_token,
            org_id,
        })
    }

    pub fn sync_plan_url(&self) -> String {
        format!("{}/api/v1/sync-plan?org_id={}", self.api_url, self.org_id)
    }
}

/// Merge remote SyncPlan into a local `[model]` section.
///
/// Local-only profiles (Cursor proxy) and other local entries whose names are
/// not present in the org plan are preserved. Org profiles replace same-named
/// local entries and add new ones.
pub fn apply_sync_plan(local: &ModelSection, plan: &SyncPlan) -> AgentResult<ModelSection> {
    let mut section = local.clone();
    let org_names: std::collections::HashSet<String> = plan
        .profiles
        .iter()
        .map(|p| p.name.to_ascii_lowercase())
        .collect();
    section.profiles.retain(|p| {
        is_local_only_profile(&p.name) || !org_names.contains(&p.name.to_ascii_lowercase())
    });

    for sp in &plan.profiles {
        if !sp.enabled {
            continue;
        }
        if is_local_only_profile(&sp.name) {
            continue;
        }
        if sp.name.eq_ignore_ascii_case(AUTO_PROFILE_NAME) {
            return Err(AgentError::Other(format!(
                "sync plan profile {:?} is reserved",
                sp.name
            )));
        }
        section
            .profiles
            .retain(|p| !p.name.eq_ignore_ascii_case(&sp.name));
        section.profiles.push(sync_profile_to_model(sp));
    }

    apply_routing(&mut section, plan);
    section.validate()?;
    Ok(section)
}

fn is_local_only_profile(name: &str) -> bool {
    LOCAL_ONLY_PROFILE_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(name))
}

fn sync_profile_to_model(sp: &SyncPlanProfile) -> ModelProfile {
    let api_key_env = sp.secret_ref.trim().to_string();
    let api_key_required = !api_key_env.is_empty();
    ModelProfile {
        name: sp.name.clone(),
        provider: sp.provider.clone(),
        model_id: sp.model_id.clone(),
        base_url: sp.base_url.clone(),
        api_key: String::new(),
        api_key_env,
        api_key_required,
        max_context_tokens: 0,
        supports_tools: if sp.provider == "cursor" {
            false
        } else {
            sp.supports_tools
        },
        supports_reasoning: sp.supports_reasoning,
        supports_vision: false,
        max_images_per_request: 0,
        input_price_per_m: None,
        output_price_per_m: None,
        cache_read_price_per_m: None,
        temperature: None,
        adapter: ModelAdapterSection::default(),
        extra_headers: BTreeMap::new(),
    }
}

fn apply_routing(section: &mut ModelSection, plan: &SyncPlan) {
    if !plan.default_profile.is_empty() {
        section.routing.default = plan.default_profile.clone();
    }
    for sp in &plan.profiles {
        if sp.routing_json.is_null() {
            continue;
        }
        let Ok(cfg) = serde_json::from_value::<RoutingJson>(sp.routing_json.clone()) else {
            continue;
        };
        if !cfg.default.is_empty() && section.routing.default.is_empty() {
            section.routing.default = cfg.default;
        }
        merge_by_approval_mode(&mut section.routing.by_approval_mode, &cfg.by_approval_mode);
        merge_by_approval_mode(
            &mut section.routing.by_approval_mode,
            &cfg.by_approval_mode_alt,
        );
    }
}

fn merge_by_approval_mode(dst: &mut ByApprovalModeRouting, src: &ByApprovalModeRouting) {
    if !src.ask.is_empty() {
        dst.ask = src.ask.clone();
    }
    if !src.auto.is_empty() {
        dst.auto = src.auto.clone();
    }
    if !src.read_only.is_empty() {
        dst.read_only = src.read_only.clone();
    }
    if !src.plan.is_empty() {
        dst.plan = src.plan.clone();
    }
    if !src.debug.is_empty() {
        dst.debug = src.debug.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ModelSection;

    fn sample_plan() -> SyncPlan {
        SyncPlan {
            version: 1,
            org_id: "00000000-0000-0000-0000-000000000001".into(),
            default_profile: "groq".into(),
            task_routing: true,
            profiles: vec![
                SyncPlanProfile {
                    name: "groq".into(),
                    label: "Groq".into(),
                    provider: "openai_compatible".into(),
                    model_id: "qwen/qwen3.6-27b".into(),
                    base_url: "https://api.groq.com/openai/v1".into(),
                    secret_ref: "GROQ_API_KEY".into(),
                    enabled: true,
                    routing_json: serde_json::json!({
                        "by_approval_mode": { "auto": "local-main", "ask": "groq" }
                    }),
                    supports_tools: true,
                    supports_reasoning: false,
                },
                SyncPlanProfile {
                    name: "disabled".into(),
                    label: "Off".into(),
                    provider: "openai_compatible".into(),
                    model_id: "x".into(),
                    base_url: "".into(),
                    secret_ref: "".into(),
                    enabled: false,
                    routing_json: Value::Null,
                    supports_tools: true,
                    supports_reasoning: false,
                },
            ],
        }
    }

    #[test]
    fn apply_preserves_local_profiles_not_in_org_plan() {
        let deepseek = ModelProfile {
            name: "deepseek".into(),
            provider: "openai_compatible".into(),
            model_id: "deepseek-chat".into(),
            base_url: "https://api.deepseek.com/v1".into(),
            api_key: String::new(),
            api_key_env: "NERVE_MODEL_DEEPSEEK".into(),
            api_key_required: true,
            max_context_tokens: 0,
            supports_tools: true,
            supports_reasoning: false,
            supports_vision: false,
            max_images_per_request: 0,
            input_price_per_m: None,
            output_price_per_m: None,
            cache_read_price_per_m: None,
            temperature: None,
            adapter: ModelAdapterSection::default(),
            extra_headers: BTreeMap::new(),
        };
        let local_main = ModelProfile {
            name: "local-main".into(),
            provider: "openai_compatible".into(),
            model_id: "gpt-4o-mini".into(),
            base_url: "http://127.0.0.1:11434/v1".into(),
            api_key: String::new(),
            api_key_env: String::new(),
            api_key_required: false,
            max_context_tokens: 0,
            supports_tools: true,
            supports_reasoning: false,
            supports_vision: false,
            max_images_per_request: 0,
            input_price_per_m: None,
            output_price_per_m: None,
            cache_read_price_per_m: None,
            temperature: None,
            adapter: ModelAdapterSection::default(),
            extra_headers: BTreeMap::new(),
        };
        let local = ModelSection {
            profiles: vec![deepseek, local_main],
            ..ModelSection::default()
        };
        let merged = apply_sync_plan(&local, &sample_plan()).expect("merge");
        assert!(merged.profiles.iter().any(|p| p.name == "deepseek"));
        assert!(merged.profiles.iter().any(|p| p.name == "local-main"));
        assert!(merged.profiles.iter().any(|p| p.name == "groq"));
    }

    #[test]
    fn apply_preserves_local_and_merges_cloud_profiles() {
        let mut local_main = ModelProfile {
            name: "local-main".into(),
            provider: "openai_compatible".into(),
            model_id: "gpt-4o-mini".into(),
            base_url: "http://127.0.0.1:11434/v1".into(),
            api_key: String::new(),
            api_key_env: String::new(),
            api_key_required: false,
            max_context_tokens: 0,
            supports_tools: true,
            supports_reasoning: false,
            supports_vision: false,
            max_images_per_request: 0,
            input_price_per_m: None,
            output_price_per_m: None,
            cache_read_price_per_m: None,
            temperature: None,
            adapter: ModelAdapterSection::default(),
            extra_headers: BTreeMap::new(),
        };
        local_main.api_key_required = false;
        let local = ModelSection {
            profiles: vec![local_main],
            ..ModelSection::default()
        };
        let merged = apply_sync_plan(&local, &sample_plan()).expect("merge");
        assert_eq!(merged.profiles.len(), 2);
        assert!(merged.profiles.iter().any(|p| p.name == "local-main"));
        let groq = merged.profiles.iter().find(|p| p.name == "groq").unwrap();
        assert_eq!(groq.api_key_env, "GROQ_API_KEY");
        assert_eq!(merged.routing.default, "groq");
        assert_eq!(merged.routing.by_approval_mode.auto, "local-main");
    }

    #[test]
    fn parse_sync_plan_json() {
        let raw = r#"{
            "version": 1,
            "org_id": "a",
            "profiles": [],
            "default_profile": "main",
            "task_routing": false
        }"#;
        let plan: SyncPlan = serde_json::from_str(raw).expect("parse");
        assert_eq!(plan.default_profile, "main");
    }
}
