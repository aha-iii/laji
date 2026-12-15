//! MemoryStore SQLite 实现。

use std::path::Path;

use laji_core::memory::{project_memory_path, MEMORY_MAX_BYTES, NOTE_MAX_BYTES};
use laji_core::{
    AgentError, AgentResult, MemoryEntry, MemorySource, MemoryStore, MemoryWriteOutcome,
    MemoryWriteRequest, GLOBAL_WORKSPACE_ID,
};
use laji_memory::{
    detect_conflict, import_legacy_markdown, pre_write_check, tokenize, WriteGateConfig,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json;
use uuid::Uuid;

use crate::{now_ms, store_err, SqliteStore};

impl SqliteStore {
    fn memory_row_to_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryEntry> {
        let source_str: String = row.get(3)?;
        let source = parse_source(&source_str).unwrap_or(MemorySource::UserConfirmed);
        Ok(MemoryEntry {
            id: row.get(0)?,
            workspace_id: row.get(1)?,
            content: row.get(2)?,
            source,
            confidence: row.get(4)?,
            created_at_ms: row.get(5)?,
            supersedes: row.get(6)?,
            revoked: row.get::<_, i64>(7)? != 0,
            tool_name: row.get(8)?,
            tool_call_id: row.get(9)?,
        })
    }
}

impl MemoryStore for SqliteStore {
    fn list_active(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, workspace_id, content, source, confidence, created_at_ms, supersedes, revoked, tool_name, tool_call_id
                 FROM memory_entries WHERE workspace_id = ?1 AND revoked = 0 ORDER BY created_at_ms DESC",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![workspace_id], Self::memory_row_to_entry)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn list_for_workspace(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
        let mut project = self.list_active(workspace_id)?;
        let global = self.list_active(GLOBAL_WORKSPACE_ID)?;
        project.extend(global);
        project.sort_by_key(|e| std::cmp::Reverse(e.created_at_ms));
        Ok(project)
    }

    fn get(&self, id: &str) -> AgentResult<Option<MemoryEntry>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, workspace_id, content, source, confidence, created_at_ms, supersedes, revoked, tool_name, tool_call_id
             FROM memory_entries WHERE id = ?1",
            params![id],
            Self::memory_row_to_entry,
        )
        .optional()
        .map_err(store_err)
    }

    fn write(&self, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
        let cfg = self
            .memory_write_gate
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let confidence = match pre_write_check(req, &cfg) {
            Ok(c) => c,
            Err(outcome) => return Ok(outcome),
        };
        let content = req.content.trim().to_string();
        let active = self.list_active(&req.workspace_id)?;
        if let Some((existing_id, reason)) = detect_conflict(&content, &active) {
            return Ok(MemoryWriteOutcome::Conflict {
                existing_id,
                reason,
            });
        }
        let conn = self.lock()?;
        if let Some(existing) = conn
            .query_row(
                "SELECT id FROM memory_entries WHERE workspace_id = ?1 AND content = ?2 AND revoked = 0",
                params![req.workspace_id, content],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(store_err)?
        {
            return Ok(MemoryWriteOutcome::Duplicate {
                existing_id: existing,
            });
        }
        let total: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(content)), 0) FROM memory_entries WHERE workspace_id = ?1 AND revoked = 0",
                params![req.workspace_id],
                |r| r.get(0),
            )
            .map_err(store_err)?;
        if total as usize + content.len() > MEMORY_MAX_BYTES {
            return Ok(MemoryWriteOutcome::Rejected {
                reason: format!(
                    "memory budget exceeded ({MEMORY_MAX_BYTES} bytes); condense or forget entries first"
                ),
            });
        }
        let id = Uuid::new_v4().to_string();
        let now = now_ms();
        conn.execute(
            "INSERT INTO memory_entries (id, workspace_id, content, source, confidence, created_at_ms, supersedes, revoked, tool_name, tool_call_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, 0, ?7, ?8)",
            params![
                id,
                req.workspace_id,
                content,
                req.source.as_str(),
                confidence,
                now,
                req.tool_name,
                req.tool_call_id,
            ],
        )
        .map_err(store_err)?;
        drop(conn);
        self.upsert_index(&id, &req.workspace_id, &content)?;
        Ok(MemoryWriteOutcome::Appended { id })
    }

    fn recall_for_workspace(
        &self,
        workspace_id: &str,
        query: &str,
        top_k: usize,
        min_score: f32,
    ) -> AgentResult<Vec<MemoryEntry>> {
        let q = tokenize(query);
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let mut all = self.list_for_workspace(workspace_id)?;
        let mut scored: Vec<(f32, MemoryEntry)> = all
            .drain(..)
            .map(|e| (score_tokens(&q, &e.content), e))
            .filter(|(s, _)| *s >= min_score)
            .collect();
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        Ok(scored.into_iter().take(top_k).map(|(_, e)| e).collect())
    }

    fn reindex_workspace(&self, workspace_id: &str) -> AgentResult<u32> {
        let entries = self.list_active(workspace_id)?;
        let mut n = 0u32;
        for e in &entries {
            self.upsert_index(&e.id, workspace_id, &e.content)?;
            n += 1;
        }
        Ok(n)
    }

    fn last_extracted_event_seq(&self, workspace_id: &str) -> AgentResult<u64> {
        let conn = self.lock()?;
        let seq: i64 = conn
            .query_row(
                "SELECT last_extract_event_seq FROM memory_workspace_meta WHERE workspace_id = ?1",
                params![workspace_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(store_err)?
            .unwrap_or(0);
        Ok(seq.max(0) as u64)
    }

    fn set_last_extracted_event_seq(&self, workspace_id: &str, seq: u64) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO memory_workspace_meta (workspace_id, last_extract_event_seq, last_consolidate_ms, sessions_since_consolidate)
             VALUES (?1, ?2, 0, 0)
             ON CONFLICT(workspace_id) DO UPDATE SET last_extract_event_seq = ?2",
            params![workspace_id, seq as i64],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn consolidate_meta(&self, workspace_id: &str) -> AgentResult<(i64, u32)> {
        let conn = self.lock()?;
        Ok(conn
            .query_row(
                "SELECT last_consolidate_ms, sessions_since_consolidate FROM memory_workspace_meta WHERE workspace_id = ?1",
                params![workspace_id],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u32)),
            )
            .optional()
            .map_err(store_err)?
            .unwrap_or((0, 0)))
    }

    fn mark_consolidated(&self, workspace_id: &str) -> AgentResult<()> {
        let conn = self.lock()?;
        let now = now_ms();
        conn.execute(
            "INSERT INTO memory_workspace_meta (workspace_id, last_extract_event_seq, last_consolidate_ms, sessions_since_consolidate)
             VALUES (?1, 0, ?2, 0)
             ON CONFLICT(workspace_id) DO UPDATE SET last_consolidate_ms = ?2, sessions_since_consolidate = 0",
            params![workspace_id, now],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn bump_consolidate_session_counter(&self, workspace_id: &str) -> AgentResult<u32> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO memory_workspace_meta (workspace_id, last_extract_event_seq, last_consolidate_ms, sessions_since_consolidate)
             VALUES (?1, 0, 0, 1)
             ON CONFLICT(workspace_id) DO UPDATE SET sessions_since_consolidate = sessions_since_consolidate + 1",
            params![workspace_id],
        )
        .map_err(store_err)?;
        let n: i64 = conn
            .query_row(
                "SELECT sessions_since_consolidate FROM memory_workspace_meta WHERE workspace_id = ?1",
                params![workspace_id],
                |r| r.get(0),
            )
            .map_err(store_err)?;
        Ok(n.max(0) as u32)
    }

    fn revoke(&self, id: &str) -> AgentResult<bool> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE memory_entries SET revoked = 1 WHERE id = ?1 AND revoked = 0",
                params![id],
            )
            .map_err(store_err)?;
        Ok(n > 0)
    }

    fn supersede(&self, old_id: &str, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
        let cfg = WriteGateConfig::default();
        let confidence = match pre_write_check(req, &cfg) {
            Ok(c) => c,
            Err(outcome) => return Ok(outcome),
        };
        let content = req.content.trim().to_string();
        if content.len() > NOTE_MAX_BYTES {
            return Ok(MemoryWriteOutcome::Rejected {
                reason: format!("note exceeds {NOTE_MAX_BYTES} bytes"),
            });
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(store_err)?;
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM memory_entries WHERE id = ?1 AND workspace_id = ?2 AND revoked = 0)",
            params![old_id, req.workspace_id],
            |row| row.get(0),
        ).map_err(store_err)?;
        let duplicate: Option<String> = tx.query_row(
            "SELECT id FROM memory_entries WHERE workspace_id = ?1 AND content = ?2
             AND revoked = 0 AND (?3 OR supersedes = ?4)",
            params![req.workspace_id, content, active, old_id],
            |row| row.get(0),
        ).optional().map_err(store_err)?;
        if let Some(existing_id) = duplicate {
            return Ok(MemoryWriteOutcome::Duplicate { existing_id });
        }
        if !active {
            return Ok(MemoryWriteOutcome::Rejected {
                reason: format!("memory id is not active in this workspace: {old_id}"),
            });
        }
        let id = Uuid::new_v4().to_string();
        tx.execute(
            "UPDATE memory_entries SET revoked = 1 WHERE id = ?1",
            params![old_id],
        ).map_err(store_err)?;
        tx.execute(
            "INSERT INTO memory_entries (id, workspace_id, content, source, confidence,
                created_at_ms, supersedes, revoked, tool_name, tool_call_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)",
            params![id, req.workspace_id, content, req.source.as_str(), confidence, now_ms(),
                old_id, req.tool_name, req.tool_call_id],
        ).map_err(store_err)?;
        Self::upsert_index_on(&tx, &id, &req.workspace_id, &content)?;
        tx.commit().map_err(store_err)?;
        Ok(MemoryWriteOutcome::Appended { id })
    }

    fn import_markdown_file(&self, workspace_id: &str, path: &Path) -> AgentResult<u32> {
        let notes = import_legacy_markdown(path)?;
        let mut count = 0u32;
        for note in notes {
            match self.write(&MemoryWriteRequest {
                workspace_id: workspace_id.to_string(),
                content: note,
                source: MemorySource::UserConfirmed,
                confidence: Some(1.0),
                tool_name: None,
                tool_call_id: None,
                user_confirmed_inferred: false,
            })? {
                MemoryWriteOutcome::Appended { .. } => count += 1,
                MemoryWriteOutcome::Duplicate { .. } => {}
                // Deferred 只可能来自 mens0；legacy 后端不做信念裁决，遇到它等于后端换人了。
                MemoryWriteOutcome::Rejected { .. }
                | MemoryWriteOutcome::Conflict { .. }
                | MemoryWriteOutcome::Deferred { .. } => {}
            }
        }
        Ok(count)
    }

    fn export_markdown(&self, workspace_id: &str, path: &Path) -> AgentResult<()> {
        let entries = self.list_active(workspace_id)?;
        if entries.is_empty() {
            if path.exists() {
                std::fs::remove_file(path).map_err(|e| AgentError::Other(e.to_string()))?;
            }
            return Ok(());
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| AgentError::Other(e.to_string()))?;
        }
        let mut lines = String::new();
        for e in entries.iter().rev() {
            let date = chrono_ms_to_date(e.created_at_ms);
            lines.push_str(&format!("- [{date}] {}\n", e.content));
        }
        std::fs::write(path, lines).map_err(|e| AgentError::Other(e.to_string()))?;
        Ok(())
    }

    fn sync_workspace(&self, workspace_id: &str, markdown_path: &Path) -> AgentResult<()> {
        if markdown_path.is_file() {
            let has_history: bool = self.lock()?.query_row(
                "SELECT EXISTS(SELECT 1 FROM memory_entries WHERE workspace_id = ?1)",
                params![workspace_id],
                |row| row.get(0),
            ).map_err(store_err)?;
            if !has_history {
                self.import_markdown_file(workspace_id, markdown_path)?;
            }
        }
        self.export_markdown(workspace_id, markdown_path)
    }
}

fn parse_source(s: &str) -> Option<MemorySource> {
    match s {
        "user_confirmed" => Some(MemorySource::UserConfirmed),
        "user_said" => Some(MemorySource::UserSaid),
        "tool_result" => Some(MemorySource::ToolResult),
        "session_digest" => Some(MemorySource::SessionDigest),
        "inferred" => Some(MemorySource::Inferred),
        "reconsolidation" => Some(MemorySource::Reconsolidation),
        _ => None,
    }
}

impl SqliteStore {
    fn upsert_index(&self, entry_id: &str, workspace_id: &str, content: &str) -> AgentResult<()> {
        let conn = self.lock()?;
        Self::upsert_index_on(&conn, entry_id, workspace_id, content)
    }

    fn upsert_index_on(
        conn: &Connection,
        entry_id: &str,
        workspace_id: &str,
        content: &str,
    ) -> AgentResult<()> {
        let tokens = tokenize(content);
        let tokens_json =
            serde_json::to_string(&tokens).map_err(|e| AgentError::Store(e.to_string()))?;
        let hash = format!("{:x}", md5_hash(content));
        conn.execute(
            "INSERT INTO memory_index (entry_id, workspace_id, tokens_json, content_hash, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(entry_id) DO UPDATE SET tokens_json = ?3, content_hash = ?4, updated_at_ms = ?5",
            params![entry_id, workspace_id, tokens_json, hash, now_ms()],
        )
        .map_err(store_err)?;
        Ok(())
    }
}

fn score_tokens(q: &[String], content: &str) -> f32 {
    let doc = tokenize(content);
    if doc.is_empty() || q.is_empty() {
        return 0.0;
    }
    let hits = q.iter().filter(|t| doc.contains(t)).count() as f32;
    hits / (q.len() as f32).sqrt()
}

fn md5_hash(s: &str) -> u32 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish() as u32
}

fn chrono_ms_to_date(ms: i64) -> String {
    use chrono::{TimeZone, Utc};
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|t| t.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

/// 首次启动：若 DB 无条目且 legacy markdown 存在，则导入并 sync 导出。
pub fn ensure_memory_migrated(
    store: &dyn MemoryStore,
    workspace_id: &str,
    workspace: &Path,
) -> AgentResult<()> {
    store.sync_workspace(workspace_id, &project_memory_path(workspace))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{MemoryStore, MemoryWriteRequest, SessionStore};
    use tempfile::tempdir;

    #[test]
    fn write_dedupe_and_revoke() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(&dir.path().join("state.db")).unwrap();
        store.migrate().unwrap();
        let ws = "/tmp/ws";
        let req = MemoryWriteRequest {
            workspace_id: ws.into(),
            content: "use WSL".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        assert!(matches!(
            store.write(&req).unwrap(),
            MemoryWriteOutcome::Appended { .. }
        ));
        assert!(matches!(
            store.write(&req).unwrap(),
            MemoryWriteOutcome::Duplicate { .. }
        ));
        let entries = store.list_active(ws).unwrap();
        assert_eq!(entries.len(), 1);
        store.revoke(&entries[0].id).unwrap();
        assert!(store.list_active(ws).unwrap().is_empty());
    }

    #[test]
    fn legacy_correction_rejects_other_workspaces_and_rolls_back_index_failure() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut req = MemoryWriteRequest {
            workspace_id: "/ws/one".into(),
            content: "old fact".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        let MemoryWriteOutcome::Appended { id } = store.write(&req).unwrap() else {
            panic!("failed to add the original fact");
        };
        req.content = "corrected fact".into();
        req.workspace_id = "/ws/two".into();
        assert!(matches!(store.supersede(&id, &req).unwrap(), MemoryWriteOutcome::Rejected { .. }));
        req.workspace_id = "/ws/one".into();
        store.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail_memory_index BEFORE INSERT ON memory_index
             BEGIN SELECT RAISE(ABORT, 'forced index failure'); END;",
        ).unwrap();
        assert!(store.supersede(&id, &req).is_err());
        assert!(!store.get(&id).unwrap().unwrap().revoked);
        assert_eq!(store.list_active("/ws/one").unwrap().len(), 1);
    }
}
