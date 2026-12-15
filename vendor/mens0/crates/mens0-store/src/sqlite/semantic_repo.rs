use std::sync::Mutex;

use mens0_contract::{
    MemoryError, MemoryProvenance, MemoryResult, MemorySource, RetainSemanticRequest, SemanticEntry, WriteOutcome, GLOBAL_WORKSPACE_ID,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use super::util::tokenize_for_index;
use uuid::Uuid;

use super::util::{now_ms, parse_source, source_str};

pub struct SemanticRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl SemanticRepo<'_> {
    pub fn list_workspace(&self, workspace_id: &str) -> MemoryResult<Vec<SemanticEntry>> {
        let mut all = self.query_workspace(workspace_id)?;
        if workspace_id != GLOBAL_WORKSPACE_ID {
            all.extend(self.query_workspace(GLOBAL_WORKSPACE_ID)?);
        }
        Ok(all)
    }

    pub fn get_by_id(&self, id: &str) -> MemoryResult<Option<SemanticEntry>> {
        self.read_active("s.id = ?1", [id]).map(|mut entries| entries.pop())
    }

    pub fn get_batch(&self, ids: &[String]) -> MemoryResult<Vec<SemanticEntry>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = serde_json::to_string(ids).map_err(|error| MemoryError(error.to_string()))?;
        self.read_active("s.id IN (SELECT value FROM json_each(?1))", [ids])
    }

    pub fn has_history(&self, workspace_id: &str) -> MemoryResult<bool> {
        let conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM semantic_entries WHERE workspace_id = ?1)",
            [workspace_id],
            |row| row.get(0),
        ).map_err(|error| MemoryError(error.to_string()))
    }

    pub fn insert(
        &self,
        workspace_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let outcome = Self::insert_row(&tx, workspace_id, content, source, confidence, None)?;
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(outcome)
    }

    pub fn retain(
        &self,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let outcome = Self::insert_on(
            &tx, &req.workspace_id, req.content.trim(), req.source, confidence, None,
        )?;
        if let WriteOutcome::Appended { id } = &outcome {
            Self::record_provenance(&tx, id, &req.provenance)?;
        }
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(outcome)
    }

    pub fn replace(
        &self,
        old_id: &str,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let outcome = Self::replace_on(
            &tx, &req.workspace_id, old_id, req.content.trim(), req.source, confidence,
        )?;
        if let WriteOutcome::Appended { id } = &outcome {
            Self::record_provenance(&tx, id, &req.provenance)?;
        }
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(outcome)
    }

    pub(super) fn record_provenance(
        conn: &Connection,
        id: &str,
        provenance: &MemoryProvenance,
    ) -> MemoryResult<()> {
        if provenance != &MemoryProvenance::default() {
            conn.execute(
                "INSERT INTO memory_write_provenance (record_id, tool_name, tool_call_id)
                 VALUES (?1, ?2, ?3)",
                params![id, provenance.tool_name, provenance.tool_call_id],
            ).map_err(|e| MemoryError(e.to_string()))?;
        }
        Ok(())
    }

    pub(super) fn replace_on(
        conn: &Connection,
        workspace_id: &str,
        old_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        let active: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM semantic_entries WHERE id = ?1 AND workspace_id = ?2 AND revoked = 0)",
            params![old_id, workspace_id],
            |row| row.get(0),
        ).map_err(|e| MemoryError(e.to_string()))?;
        if !active {
            let replacement: Option<String> = conn.query_row(
                "SELECT id FROM semantic_entries WHERE supersedes = ?1 AND workspace_id = ?2 AND content = ?3 AND revoked = 0",
                params![old_id, workspace_id, content],
                |row| row.get(0),
            ).optional().map_err(|e| MemoryError(e.to_string()))?;
            return Ok(match replacement {
                Some(existing_id) => WriteOutcome::Duplicate { existing_id },
                None => WriteOutcome::Rejected { reason: "memory is not active in this workspace".into() },
            });
        }
        let outcome = Self::insert_on(conn, workspace_id, content, source, confidence, Some(old_id))?;
        if matches!(outcome, WriteOutcome::Appended { .. }) {
            conn.execute("UPDATE semantic_entries SET revoked = 1 WHERE id = ?1", params![old_id])
                .map_err(|e| MemoryError(e.to_string()))?;
        }
        Ok(outcome)
    }

    pub(super) fn insert_on(
        conn: &Connection,
        workspace_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
        supersedes: Option<&str>,
    ) -> MemoryResult<WriteOutcome> {
        let duplicate = conn.query_row(
            "SELECT id FROM semantic_entries WHERE workspace_id = ?1 AND content = ?2 COLLATE NOCASE AND revoked = 0",
            params![workspace_id, content],
            |r| r.get(0),
        ).optional().map_err(|e| MemoryError(e.to_string()))?;
        if let Some(existing_id) = duplicate {
            return Ok(WriteOutcome::Duplicate { existing_id });
        }
        Self::insert_row(conn, workspace_id, content, source, confidence, supersedes)
    }

    fn insert_row(
        conn: &Connection,
        workspace_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
        supersedes: Option<&str>,
    ) -> MemoryResult<WriteOutcome> {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO semantic_entries (id, workspace_id, content, source, confidence, base_weight, effective_weight, recall_count, last_recalled_ms, created_at_ms, revoked, supersedes)
             VALUES (?1, ?2, ?3, ?4, ?5, 1.0, ?5, 0, 0, ?6, 0, ?7)",
            params![id, workspace_id, content, source_str(source), confidence, now_ms(), supersedes],
        ).map_err(|e| MemoryError(e.to_string()))?;
        Self::upsert_index(conn, &id, workspace_id, content)?;
        Ok(WriteOutcome::Appended { id })
    }

    pub fn revoke(&self, id: &str) -> MemoryResult<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let n = conn
            .execute(
                "UPDATE semantic_entries SET revoked = 1 WHERE id = ?1",
                params![id],
            )
            .map_err(|e| MemoryError(e.to_string()))?;
        Ok(n > 0)
    }

    pub fn touch_recalled_ids(&self, entry_ids: &[String]) -> MemoryResult<()> {
        if entry_ids.is_empty() {
            return Ok(());
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let now = now_ms();
        for id in entry_ids {
            conn.execute(
                "UPDATE semantic_entries SET recall_count = recall_count + 1, last_recalled_ms = ?2 WHERE id = ?1",
                params![id, now],
            )
            .map_err(|e| MemoryError(e.to_string()))?;
        }
        Ok(())
    }

    pub fn update_entry(&self, entry: &SemanticEntry) -> MemoryResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        conn.execute(
            "UPDATE semantic_entries SET content = ?2, source = ?3, confidence = ?4, base_weight = ?5, effective_weight = ?6
             WHERE id = ?1 AND revoked = 0",
            params![
                entry.id,
                entry.content,
                source_str(entry.source),
                entry.confidence,
                entry.base_weight,
                entry.effective_weight,
            ],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Self::upsert_index(&conn, &entry.id, &entry.workspace_id, &entry.content)?;
        Ok(())
    }

    fn query_workspace(&self, workspace_id: &str) -> MemoryResult<Vec<SemanticEntry>> {
        self.read_active("s.workspace_id = ?1 ORDER BY created_at_ms DESC, s.id DESC", [workspace_id])
    }

    fn read_active(
        &self,
        filter: &str,
        parameters: impl rusqlite::Params,
    ) -> MemoryResult<Vec<SemanticEntry>> {
        let conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn.prepare(&format!(
            "SELECT s.id, s.workspace_id, s.content, s.source, s.confidence, s.base_weight,
                s.effective_weight, s.recall_count, s.last_recalled_ms, s.created_at_ms,
                s.supersedes, s.revoked, p.tool_name, p.tool_call_id
             FROM semantic_entries s LEFT JOIN memory_write_provenance p ON p.record_id = s.id
             WHERE s.revoked = 0 AND {filter}",
        )).map_err(|error| MemoryError(error.to_string()))?;
        let rows = stmt
            .query_map(parameters, |row| {
                Ok(SemanticEntry {
                    id: row.get(0)?,
                    workspace_id: row.get(1)?,
                    content: row.get(2)?,
                    source: parse_source(row.get::<_, String>(3)?),
                    confidence: row.get(4)?,
                    base_weight: row.get(5)?,
                    effective_weight: row.get(6)?,
                    recall_count: row.get::<_, i64>(7)? as u32,
                    last_recalled_ms: row.get(8)?,
                    created_at_ms: row.get(9)?,
                    supersedes: row.get(10)?,
                    revoked: row.get::<_, i64>(11)? != 0,
                    provenance: MemoryProvenance {
                        tool_name: row.get(12)?,
                        tool_call_id: row.get(13)?,
                    },
                })
            })
            .map_err(|e| MemoryError(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| MemoryError(e.to_string()))
    }

    fn upsert_index(
        conn: &Connection,
        entry_id: &str,
        workspace_id: &str,
        content: &str,
    ) -> MemoryResult<()> {
        let tokens = tokenize_for_index(content);
        let tokens_json = serde_json::to_string(&tokens).map_err(|e| MemoryError(e.to_string()))?;
        conn.execute(
            "INSERT INTO semantic_index (entry_id, workspace_id, tokens_json, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(entry_id) DO UPDATE SET tokens_json = ?3, updated_at_ms = ?4",
            params![entry_id, workspace_id, tokens_json, now_ms()],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use mens0_contract::{MemorySource, RetainSemanticRequest, WriteOutcome};
    use mens0_ports::MemoryRepository;
    use rusqlite::Connection;

    use super::super::SqliteMemoryStore;

    #[test]
    fn replacement_rolls_back_when_indexing_fails() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("memory.db");
        let store = SqliteMemoryStore::open(&path).unwrap();
        let WriteOutcome::Appended { id } = store
            .insert_semantic("ws", "original", MemorySource::UserConfirmed, 1.0)
            .unwrap()
        else {
            panic!("original was not written");
        };

        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_new_index BEFORE INSERT ON semantic_index
             BEGIN SELECT RAISE(ABORT, 'test index insertion failure'); END;",
        ).unwrap();
        let request = RetainSemanticRequest {
            workspace_id: "ws".into(),
            content: "replacement".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        };
        assert!(store.replace_semantic(&id, &request, 1.0).is_err());
        assert_eq!(store.get_semantic(&id).unwrap().unwrap().content, "original");
        assert_eq!(store.list_semantic_active("ws").unwrap().len(), 1);
    }
}
