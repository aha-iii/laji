//! 本地 mens0.db 只读排查（CLI `laji memory replay`）。

use std::path::Path;

use laji_core::AgentResult;
use mens0_client::open_embedded;
use mens0_config::MemorySection as M0MemorySection;
use mens0_contract::Episode;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct SessionEpisodeRow {
    pub id: String,
    pub title: String,
    pub narrative: String,
    pub outcome_excerpt: String,
    pub created_at_ms: i64,
}

/// 列出与 `session_root_run_id` 匹配的 episodic 行（跨 workspace 扫 active episodes）。
pub fn list_episodes_for_session(
    db_path: &Path,
    session_root_run_id: &str,
) -> AgentResult<Vec<SessionEpisodeRow>> {
    let engine = open_embedded(db_path, M0MemorySection::default())
        .map_err(|e| laji_core::AgentError::Store(e.0))?;
    let workspaces = engine
        .repo
        .list_tracked_workspace_ids()
        .map_err(|e| laji_core::AgentError::Store(e.0))?;
    let mut rows = Vec::new();
    for ws in workspaces {
        let eps = engine
            .repo
            .list_episodes_active(&ws, 256)
            .map_err(|e| laji_core::AgentError::Store(e.0))?;
        for e in eps
            .iter()
            .filter(|e| e.session_root_run_id == session_root_run_id && !e.revoked)
        {
            rows.push(episode_row(e));
        }
    }
    rows.sort_by_key(|r| r.created_at_ms);
    Ok(rows)
}

fn episode_row(e: &Episode) -> SessionEpisodeRow {
    SessionEpisodeRow {
        id: e.id.clone(),
        title: e.title.clone(),
        narrative: e.narrative.clone(),
        outcome_excerpt: e.outcome_excerpt.clone(),
        created_at_ms: e.created_at_ms,
    }
}
