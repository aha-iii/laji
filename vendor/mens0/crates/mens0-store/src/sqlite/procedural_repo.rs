use std::sync::Mutex;

use mens0_contract::{MemoryError, MemoryResult, SkillHint};
use rusqlite::{params, Connection};
use uuid::Uuid;

use super::util::now_ms;

pub struct ProceduralRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl ProceduralRepo<'_> {
    pub fn insert(
        &self,
        workspace_id: &str,
        skill_id: &str,
        run_id: Option<&str>,
        success: bool,
        context_hash: &str,
    ) -> MemoryResult<String> {
        let id = Uuid::new_v4().to_string();
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        conn.execute(
            "INSERT INTO procedural_traces (id, workspace_id, skill_id, run_id, success, context_hash, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                workspace_id,
                skill_id,
                run_id,
                success as i64,
                context_hash,
                now_ms()
            ],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(id)
    }

    pub fn skill_hints(&self, workspace_id: &str, limit: usize) -> MemoryResult<Vec<SkillHint>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT skill_id, MAX(created_at_ms) AS last_ms, AVG(CAST(success AS REAL)) AS rate
                 FROM procedural_traces WHERE workspace_id = ?1
                 GROUP BY skill_id ORDER BY rate DESC, last_ms DESC LIMIT ?2",
            )
            .map_err(|e| MemoryError(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id, limit as i64], |row| {
                Ok(SkillHint {
                    skill_id: row.get(0)?,
                    score: row.get::<_, f64>(2)? as f32,
                    last_success_ms: row.get(1)?,
                })
            })
            .map_err(|e| MemoryError(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| MemoryError(e.to_string()))
    }
}
