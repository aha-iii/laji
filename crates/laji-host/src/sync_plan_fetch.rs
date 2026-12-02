//! Pull org model SyncPlan from control-api and hot-reload `ModelRouter`.

use std::sync::Arc;

use std::time::Duration;
use tokio::sync::RwLock;

use laji_core::{apply_sync_plan, ModelRouter, ModelSection, SyncPlan, SyncPlanEnv};
use laji_model::builtin_price_table;
use tracing::{info, warn};

pub async fn fetch_sync_plan(env: &SyncPlanEnv) -> Result<SyncPlan, String> {
    let url = env.sync_plan_url();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .bearer_auth(&env.daemon_token)
        .header("X-Org-ID", &env.org_id)
        .send()
        .await
        .map_err(|e| format!("sync-plan request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("sync-plan HTTP {status}: {body}"));
    }
    resp.json::<SyncPlan>()
        .await
        .map_err(|e| format!("sync-plan JSON: {e}"))
}

pub fn merge_model_section(local: &ModelSection, plan: &SyncPlan) -> Result<ModelSection, String> {
    apply_sync_plan(local, plan).map_err(|e| e.to_string())
}

pub fn build_router(section: &ModelSection) -> Result<ModelRouter, String> {
    ModelRouter::from_section(section, builtin_price_table()).map_err(|e| e.to_string())
}

/// When SyncPlan env is configured, fetch once at startup and merge into `[model]`.
pub async fn initial_model_section(local: ModelSection) -> ModelSection {
    merged_model_section(&local).await
}

/// Merge local `[model]` with org SyncPlan when configured.
pub async fn merged_model_section(local: &ModelSection) -> ModelSection {
    let Some(env) = SyncPlanEnv::from_process_env() else {
        return local.clone();
    };
    match fetch_sync_plan(&env).await {
        Ok(plan) => match merge_model_section(local, &plan) {
            Ok(merged) => {
                info!(
                    org_id = %plan.org_id,
                    profiles = plan.profiles.iter().filter(|p| p.enabled).count(),
                    "sync-plan applied"
                );
                merged
            }
            Err(e) => {
                warn!("sync-plan merge failed: {e}; using local config only");
                local.clone()
            }
        },
        Err(e) => {
            warn!("sync-plan fetch failed: {e}; using local config only");
            local.clone()
        }
    }
}

/// Poll control-api every 60s and swap the in-memory router on success.
pub fn spawn_sync_plan_poll(
    local_base: Arc<RwLock<ModelSection>>,
    router: Arc<RwLock<ModelRouter>>,
) {
    let Some(env) = SyncPlanEnv::from_process_env() else {
        return;
    };
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.tick().await;
        loop {
            interval.tick().await;
            let local = local_base.read().await.clone();
            match fetch_sync_plan(&env).await {
                Ok(plan) => match merge_model_section(&local, &plan) {
                    Ok(section) => match build_router(&section) {
                        Ok(next) => {
                            let mut guard = router.write().await;
                            *guard = next;
                            info!(org_id = %plan.org_id, "sync-plan hot-reloaded model router");
                        }
                        Err(e) => warn!("sync-plan router rebuild failed: {e}"),
                    },
                    Err(e) => warn!("sync-plan merge failed: {e}"),
                },
                Err(e) => warn!("sync-plan poll failed: {e}"),
            }
        }
    });
}
