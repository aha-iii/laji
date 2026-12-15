use std::sync::Mutex;

use mens0_contract::{MemoryError, MemoryResult, WorkspaceMeta};
use rusqlite::{params, Connection};

pub struct MetaRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl MetaRepo<'_> {
    pub fn bump_session_counter(&self, workspace_id: &str) -> MemoryResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        Self::bump_counter_on(&conn, workspace_id)
    }

    pub(super) fn bump_counter_on(conn: &Connection, workspace_id: &str) -> MemoryResult<()> {
        conn.execute(
            "INSERT INTO workspace_meta (workspace_id, last_consolidate_ms, sessions_since_consolidate)
             VALUES (?1, 0, 1)
             ON CONFLICT(workspace_id) DO UPDATE SET sessions_since_consolidate = sessions_since_consolidate + 1",
            params![workspace_id],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }

    pub fn get(&self, workspace_id: &str) -> MemoryResult<WorkspaceMeta> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        match conn.query_row(
            "SELECT workspace_id, last_consolidate_ms, sessions_since_consolidate, last_extract_event_seq
             FROM workspace_meta WHERE workspace_id = ?1",
            params![workspace_id],
            |row| {
                Ok(WorkspaceMeta {
                    workspace_id: row.get(0)?,
                    last_consolidate_ms: row.get(1)?,
                    sessions_since_consolidate: row.get::<_, i64>(2)? as u32,
                    last_extract_event_seq: row.get::<_, i64>(3)? as u64,
                })
            },
        ) {
            Ok(m) => Ok(m),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(WorkspaceMeta::empty(workspace_id)),
            Err(e) => Err(MemoryError(e.to_string())),
        }
    }

    pub fn mark_consolidated(&self, workspace_id: &str, at_ms: i64) -> MemoryResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        conn.execute(
            "INSERT INTO workspace_meta (workspace_id, last_consolidate_ms, sessions_since_consolidate)
             VALUES (?1, ?2, 0)
             ON CONFLICT(workspace_id) DO UPDATE SET last_consolidate_ms = ?2, sessions_since_consolidate = 0",
            params![workspace_id, at_ms],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }

    pub fn set_last_extract_event_seq(&self, workspace_id: &str, seq: u64) -> MemoryResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        conn.execute(
            "INSERT INTO workspace_meta (workspace_id, last_consolidate_ms, sessions_since_consolidate, last_extract_event_seq)
             VALUES (?1, 0, 0, ?2)
             ON CONFLICT(workspace_id) DO UPDATE SET last_extract_event_seq = ?2",
            params![workspace_id, seq as i64],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }

    pub fn list_workspace_ids(&self) -> MemoryResult<Vec<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn
            .prepare("SELECT workspace_id FROM workspace_meta")
            .map_err(|e| MemoryError(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| MemoryError(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| MemoryError(e.to_string()))
    }
}
