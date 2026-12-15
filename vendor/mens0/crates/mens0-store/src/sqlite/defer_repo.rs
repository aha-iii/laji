use std::sync::Mutex;

use mens0_contract::{DeferredBelief, MemoryError, MemoryProvenance, MemoryResult, MemorySource, WriteOutcome};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use super::util::now_ms;

pub struct DeferRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl DeferRepo<'_> {
    pub fn insert(
        &self,
        id: &str,
        workspace_id: &str,
        content: &str,
        conflicts_with: Option<&str>,
        reason: &str,
        provenance: &MemoryProvenance,
    ) -> MemoryResult<String> {
        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let existing: Option<String> = tx.query_row(
            "SELECT id FROM belief_defer_queue WHERE workspace_id = ?1
             AND candidate_content = ?2 AND conflicts_with_id IS ?3 AND resolved = 0
             ORDER BY created_at_ms, id LIMIT 1",
            params![workspace_id, content, conflicts_with],
            |row| row.get(0),
        ).optional().map_err(|e| MemoryError(e.to_string()))?;
        if let Some(existing) = existing {
            return Ok(existing);
        }
        tx.execute(
            "INSERT INTO belief_defer_queue (id, workspace_id, candidate_content, conflicts_with_id, reason, created_at_ms, resolved)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![id, workspace_id, content, conflicts_with, reason, now_ms()],
        ).map_err(|e| MemoryError(e.to_string()))?;
        super::semantic_repo::SemanticRepo::record_provenance(&tx, id, provenance)?;
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(id.to_owned())
    }

    /// 行 → DTO；列顺序必须与下面各查询一致。
    fn row_to_deferred(row: &rusqlite::Row<'_>) -> rusqlite::Result<DeferredBelief> {
        Ok(DeferredBelief {
            id: row.get(0)?,
            workspace_id: row.get(1)?,
            candidate_content: row.get(2)?,
            conflicts_with_id: row.get(3)?,
            reason: row.get(4)?,
            created_at_ms: row.get(5)?,
        })
    }

    const COLUMNS: &'static str =
        "id, workspace_id, candidate_content, conflicts_with_id, reason, created_at_ms";

    /// 单条挂起项（含已裁决的）。
    pub fn get(&self, defer_id: &str) -> MemoryResult<Option<DeferredBelief>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {} FROM belief_defer_queue WHERE id = ?1",
                Self::COLUMNS
            ))
            .map_err(|e| MemoryError(e.to_string()))?;
        let mut rows = stmt
            .query_map(params![defer_id], Self::row_to_deferred)
            .map_err(|e| MemoryError(e.to_string()))?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| MemoryError(e.to_string()))?)),
            None => Ok(None),
        }
    }

    /// 未裁决项，按创建时间升序。
    pub fn list_open(&self, workspace_id: &str) -> MemoryResult<Vec<DeferredBelief>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {} FROM belief_defer_queue WHERE workspace_id = ?1 AND resolved = 0 \
                 ORDER BY created_at_ms ASC",
                Self::COLUMNS
            ))
            .map_err(|e| MemoryError(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id], Self::row_to_deferred)
            .map_err(|e| MemoryError(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| MemoryError(e.to_string()))
    }

    pub fn accept(&self, defer_id: &str) -> MemoryResult<bool> {
        use super::semantic_repo::SemanticRepo;

        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let item = tx.query_row(
            &format!("SELECT {} FROM belief_defer_queue WHERE id = ?1 AND resolved = 0", Self::COLUMNS),
            params![defer_id],
            Self::row_to_deferred,
        ).optional().map_err(|e| MemoryError(e.to_string()))?;
        let Some(item) = item else { return Ok(false) };
        let content = item.candidate_content.trim();
        if content.is_empty() {
            return Err(MemoryError("deferred memory is empty".into()));
        }
        let outcome = match item.conflicts_with_id.as_deref() {
            Some(id) => SemanticRepo::replace_on(
                &tx, &item.workspace_id, id, content, MemorySource::UserConfirmed, 1.0,
            )?,
            None => SemanticRepo::insert_on(
                &tx, &item.workspace_id, content, MemorySource::UserConfirmed, 1.0, None,
            )?,
        };
        match outcome {
            WriteOutcome::Appended { id } => {
                tx.execute(
                    "INSERT INTO memory_write_provenance (record_id, tool_name, tool_call_id)
                     SELECT ?1, tool_name, tool_call_id FROM memory_write_provenance WHERE record_id = ?2",
                    params![id, defer_id],
                ).map_err(|e| MemoryError(e.to_string()))?;
            }
            WriteOutcome::Rejected { reason } => return Err(MemoryError(reason)),
            _ => {}
        }
        tx.execute("UPDATE belief_defer_queue SET resolved = 1 WHERE id = ?1", params![defer_id])
            .map_err(|e| MemoryError(e.to_string()))?;
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(true)
    }

    /// 标记已裁决；`false` = 没这条或已裁决过。
    pub fn mark_resolved(&self, defer_id: &str) -> MemoryResult<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let changed = conn
            .execute(
                "UPDATE belief_defer_queue SET resolved = 1 WHERE id = ?1 AND resolved = 0",
                params![defer_id],
            )
            .map_err(|e| MemoryError(e.to_string()))?;
        Ok(changed > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn seeded() -> Mutex<Connection> {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE belief_defer_queue (
                id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, candidate_content TEXT NOT NULL,
                conflicts_with_id TEXT, reason TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
                resolved INTEGER NOT NULL DEFAULT 0);",
        )
        .expect("schema");
        Mutex::new(conn)
    }

    #[test]
    fn insert_list_resolve_round_trip() {
        let conn = seeded();
        let repo = DeferRepo { conn: &conn };
        repo.insert(
            "d1",
            "/w",
            "本项目跑 Java 测试必须走 WSL",
            Some("s1"),
            "similar scope",
            &MemoryProvenance::default(),
        )
        .expect("insert");
        repo.insert("d2", "/w", "另一条候选", None, "similar scope", &MemoryProvenance::default())
            .expect("insert");

        let open = repo.list_open("/w").expect("list");
        assert_eq!(
            open.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(),
            vec!["d1", "d2"]
        );
        assert_eq!(open[0].conflicts_with_id.as_deref(), Some("s1"));

        assert!(repo.mark_resolved("d1").expect("resolve"));
        // 幂等：重复裁决不再改行。
        assert!(!repo.mark_resolved("d1").expect("resolve twice"));
        assert_eq!(repo.list_open("/w").expect("list").len(), 1);
        // 已裁决项仍可按 id 取回（裁决流程需要候选正文）。
        assert_eq!(
            repo.get("d1").expect("get").map(|d| d.id),
            Some("d1".into())
        );
        assert!(repo.get("missing").expect("get").is_none());
    }
}
