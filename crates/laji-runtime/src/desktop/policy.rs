//! Session budgets are independent from per-request timeouts.
use super::*;

fn round_limit(configured: u32, requested: u32) -> u32 {
    let configured = configured.clamp(1, 200);
    if requested == 0 { configured } else { configured.min(requested) }
}

#[test]
fn explicit_limits_always_bound_settings() {
    for steps in [1, 15, 16, 17, 20, 24] { assert_eq!(round_limit(24, steps), steps); }
    assert_eq!(round_limit(24, 0), 24);
    assert_eq!(round_limit(6, 16), 6);
}

#[derive(Debug, Clone)]
pub(super) struct DesktopRunConfig {
    pub(super) enabled: bool,
    pub(super) calibrate: bool,
    pub(super) timeout_secs: u64,
    pub(super) max_rounds: u32,
    pub(super) reasoning_timeout_secs: u64,
    pub(super) stuck_click_limit: u32,
}

pub(super) fn load_desktop_run_config(requested_steps: u32) -> DesktopRunConfig {
    let settings_val: Option<Value> = std::fs::read_to_string(
        laji_core::config::config_dir().join("laji-settings.json"),
    )
    .ok()
    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    from_document(settings_val.as_ref(), requested_steps)
}

fn from_document(doc:Option<&Value>, requested_steps:u32) -> DesktopRunConfig {
    let settings = doc.map(|v|v.get("values").or_else(||v.get("settings")).unwrap_or(v));

    // Progress-based keepalive: generous 5-minute ceiling so slow/reasoning models
    // are never killed mid-task while still making forward progress.
    let mut timeout_secs = settings
        .and_then(|s| s.get("computerUseTimeoutSecs"))
        .and_then(Value::as_u64)
        .unwrap_or(300);
    let mut max_rounds = settings
        .and_then(|s| s.get("computerUseMaxRounds"))
        .and_then(Value::as_u64)
        .map(|v| v.min(200) as u32)
        .unwrap_or(24);
    let mut reasoning_timeout_secs = 8u64;
    let mut stuck_click_limit = 5u32;
    if let Ok(v) = std::env::var("LAJI_DESKTOP_TIMEOUT_SECS") {
        if let Ok(n) = v.trim().parse::<u64>() {
            timeout_secs = n;
        }
    }
    if let Ok(v) = std::env::var("LAJI_DESKTOP_MAX_ROUNDS") {
        if let Ok(n) = v.trim().parse::<u32>() {
            max_rounds = n;
        }
    }
    if let Ok(v) = std::env::var("LAJI_DESKTOP_REASONING_TIMEOUT_SECS") {
        if let Ok(n) = v.trim().parse::<u64>() {
            reasoning_timeout_secs = n;
        }
    }
    if let Ok(v) = std::env::var("LAJI_DESKTOP_STUCK_CLICKS") {
        if let Ok(n) = v.trim().parse::<u32>() {
            stuck_click_limit = n;
        }
    }

    DesktopRunConfig {
        enabled: settings.and_then(|s| s.get("computerUseEnabled")).and_then(Value::as_bool).unwrap_or(true),
        calibrate: settings.and_then(|s|s.get("computerUseCalibrate")).and_then(Value::as_bool).unwrap_or(false),
        timeout_secs: timeout_secs.clamp(60, 7200),
        max_rounds: round_limit(max_rounds, requested_steps),
        reasoning_timeout_secs: reasoning_timeout_secs.clamp(8, 60),
        stuck_click_limit: stuck_click_limit.min(20),
    }
}


#[test]
fn published_settings_are_read_from_values() {
    let doc = json!({"version":1, "values":{"computerUseCalibrate":true,"computerUseMaxRounds":17,"computerUseTimeoutSecs":120}});
    let policy = from_document(Some(&doc),0);
    assert!(policy.calibrate);
    assert_eq!(policy.max_rounds,17);
    assert_eq!(policy.timeout_secs,120);
    assert!(!from_document(None,0).calibrate);
}
