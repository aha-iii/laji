use std::sync::Mutex;

use mens0_contract::{MemoryError, MemoryResult};
use rusqlite::{params, Connection};

pub struct ReconsolidationRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl ReconsolidationRepo<'_> {
    pub fn insert_event(
        &self,
        event_id: &str,
        workspace_id: &str,
        trigger: &str,
        recall_query: &str,
        ops_json: &str,
        created_at_ms: i64,
    ) -> MemoryResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        conn.execute(
            "INSERT INTO reconsolidation_events (id, workspace_id, trigger, recall_query, ops_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                event_id,
                workspace_id,
                trigger,
                recall_query,
                ops_json,
                created_at_ms
            ],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }
}
