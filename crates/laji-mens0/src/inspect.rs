//! Read-only episode history for `laji memory replay`, including older snapshots.

use std::path::Path;

use laji_core::{AgentError, AgentResult};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct SessionEpisodeRow {
    pub id: String,
    pub title: String,
    pub narrative: String,
    pub outcome_excerpt: String,
    pub created_at_ms: i64,
}

pub fn list_episodes_for_session(
    db_path: &Path,
    session_root_run_id: &str,
) -> AgentResult<Vec<SessionEpisodeRow>> {
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let store_error = |error: rusqlite::Error| AgentError::Store(error.to_string());
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(store_error)?;
    let mut stmt = conn.prepare(
        "SELECT id, title, narrative, outcome_excerpt, created_at_ms FROM episodes
         WHERE session_root_run_id = ?1 AND revoked = 0 ORDER BY created_at_ms, id",
    ).map_err(store_error)?;
    let rows = stmt.query_map([session_root_run_id], |row| {
        Ok(SessionEpisodeRow {
            id: row.get(0)?,
            title: row.get(1)?,
            narrative: row.get(2)?,
            outcome_excerpt: row.get(3)?,
            created_at_ms: row.get(4)?,
        })
    }).map_err(store_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(store_error)
}
