use std::sync::Mutex;

use mens0_contract::{CommitSessionRequest, Episode, EpisodeSearch, MemoryError, MemoryResult, MemorySource};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use super::util::now_ms;

pub struct EpisodeRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl EpisodeRepo<'_> {
    pub fn insert(&self, req: &CommitSessionRequest) -> MemoryResult<String> {
        let id = Uuid::new_v4().to_string();
        let coverage_json =
            serde_json::to_string(&req.coverage).map_err(|e| MemoryError(e.to_string()))?;
        let files_json =
            serde_json::to_string(&req.files_changed).map_err(|e| MemoryError(e.to_string()))?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        Self::insert_on(&conn, req, &id, &coverage_json, &files_json)?;
        Ok(id)
    }

    pub fn commit(
        &self,
        req: &CommitSessionRequest,
        digest: Option<(&str, f32)>,
        observed_at_ms: Option<i64>,
    ) -> MemoryResult<String> {
        let mut conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| MemoryError(e.to_string()))?;
        let existing: Option<(String, i64)> = tx.query_row(
            "SELECT id, activity_at_ms FROM current_episodes
             WHERE workspace_id = ?1 AND session_root_run_id = ?2",
            params![req.workspace_id, req.session_root_run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(|e| MemoryError(e.to_string()))?;
        if let Some((id, revision)) = &existing {
            if observed_at_ms.is_some_and(|observed| observed <= *revision) {
                return Ok(id.clone());
            }
        } else {
            let revoked: Option<String> = tx.query_row(
                "SELECT id FROM episodes WHERE workspace_id = ?1 AND session_root_run_id = ?2
                 AND revoked = 1 ORDER BY created_at_ms DESC, id DESC LIMIT 1",
                params![req.workspace_id, req.session_root_run_id],
                |row| row.get(0),
            ).optional().map_err(|e| MemoryError(e.to_string()))?;
            if let Some(id) = revoked {
                return Ok(id);
            }
        }
        let coverage_json = serde_json::to_string(&req.coverage)
            .map_err(|e| MemoryError(e.to_string()))?;
        let files_json = serde_json::to_string(&req.files_changed)
            .map_err(|e| MemoryError(e.to_string()))?;
        let id = if let Some((id, _)) = existing {
            tx.execute(
                "UPDATE episodes SET title = ?2, narrative = ?3,
                    coverage_json = (SELECT json_group_array(json(value)) FROM (
                        SELECT value FROM json_each(episodes.coverage_json)
                        UNION SELECT value FROM json_each(?4)
                    )),
                    files_changed_json = (SELECT json_group_array(value) FROM (
                        SELECT value FROM json_each(episodes.files_changed_json)
                        UNION SELECT value FROM json_each(?5)
                    )),
                    outcome_excerpt = ?6 WHERE id = ?1",
                params![id, req.title, req.narrative, coverage_json, files_json, req.outcome_excerpt],
            ).map_err(|e| MemoryError(e.to_string()))?;
            id
        } else {
            let id = Uuid::new_v4().to_string();
            Self::insert_on(&tx, req, &id, &coverage_json, &files_json)?;
            super::meta_repo::MetaRepo::bump_counter_on(&tx, &req.workspace_id)?;
            if let Some((content, confidence)) = digest {
                super::semantic_repo::SemanticRepo::insert_on(
                    &tx, &req.workspace_id, content, MemorySource::SessionDigest, confidence, None,
                )?;
            }
            id
        };
        tx.execute(
            "INSERT INTO episode_revisions (episode_id, observed_at_ms) VALUES (?1, ?2)
             ON CONFLICT(episode_id) DO UPDATE SET observed_at_ms = excluded.observed_at_ms",
            params![id, observed_at_ms.unwrap_or_else(now_ms)],
        ).map_err(|e| MemoryError(e.to_string()))?;
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(id)
    }

    fn insert_on(
        conn: &Connection,
        req: &CommitSessionRequest,
        id: &str,
        coverage_json: &str,
        files_json: &str,
    ) -> MemoryResult<()> {
        conn.execute(
            "INSERT INTO episodes (id, workspace_id, session_root_run_id, title, narrative, coverage_json, files_changed_json, outcome_excerpt, created_at_ms, revoked)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0)",
            params![
                id,
                req.workspace_id,
                req.session_root_run_id,
                req.title,
                req.narrative,
                coverage_json,
                files_json,
                req.outcome_excerpt,
                now_ms()
            ],
        )
        .map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }

    pub fn list_active(&self, workspace_id: &str, limit: usize) -> MemoryResult<Vec<Episode>> {
        self.read_current(
            "ORDER BY activity_at_ms DESC, id DESC LIMIT ?2",
            params![workspace_id, limit as i64],
        )
    }

    pub fn search_current(
        &self,
        workspace_id: &str,
        search: &EpisodeSearch,
        limit: usize,
    ) -> MemoryResult<Vec<Episode>> {
        if limit == 0 || (search.terms.is_empty() && search.paths.is_empty() && search.recorded_in.is_none()) {
            return Ok(Vec::new());
        }
        let terms = serde_json::to_string(&search.terms).map_err(|error| MemoryError(error.to_string()))?;
        let paths = serde_json::to_string(&search.paths).map_err(|error| MemoryError(error.to_string()))?;
        let start = search.recorded_in.map(|(start, _)| start);
        let end = search.recorded_in.map(|(_, end)| end);
        // Rank compact candidates before reading their full episode payloads.
        // The view already filters archived snapshots and revoked rows.
        self.read_current(
            "AND id IN (
                WITH terms AS (SELECT value FROM json_each(?2)),
                     paths AS (SELECT value FROM json_each(?3)),
                     matches AS MATERIALIZED (
                         SELECT id, activity_at_ms,
                            (SELECT count(*) FROM terms
                             WHERE instr(lower(title || ' ' || narrative || ' ' || outcome_excerpt), value) > 0
                            ) AS text_hits,
                            CASE WHEN EXISTS(SELECT 1 FROM paths) THEN (
                                EXISTS(
                                    SELECT 1 FROM json_each(recall_files_json) AS file
                                    JOIN paths ON replace(file.value, char(92), '/') IN (paths.value, './' || paths.value)
                                ) OR EXISTS(
                                    SELECT 1 FROM json_each(CASE WHEN json_valid(coverage_json)
                                                                THEN coverage_json ELSE '[]' END) AS ref
                                    JOIN paths ON replace(
                                        json_extract(CASE WHEN ref.type = 'object' THEN ref.value ELSE '{}' END, '$.path'),
                                        char(92), '/'
                                    ) IN (paths.value, './' || paths.value)
                                )
                            ) ELSE 0 END AS path_match
                         FROM current_episodes
                         WHERE workspace_id = ?1
                           AND (?4 IS NULL OR (created_at_ms >= ?4 AND created_at_ms < ?5))
                     )
                 SELECT id FROM matches
                 WHERE text_hits > 0 OR path_match > 0 OR ?4 IS NOT NULL
                 ORDER BY path_match DESC, text_hits DESC, activity_at_ms DESC, id DESC LIMIT ?6
             )
             ORDER BY activity_at_ms DESC, id DESC",
            params![workspace_id, terms, paths, start, end, limit as i64],
        )
    }

    pub fn get_current(&self, workspace_id: &str, ids: &[String]) -> MemoryResult<Vec<Episode>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = serde_json::to_string(ids).map_err(|error| MemoryError(error.to_string()))?;
        self.read_current(
            "AND id IN (SELECT value FROM json_each(?2))",
            params![workspace_id, ids],
        )
    }

    fn read_current(
        &self,
        filter: &str,
        parameters: impl rusqlite::Params,
    ) -> MemoryResult<Vec<Episode>> {
        let conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn.prepare(&format!(
            "SELECT id, workspace_id, session_root_run_id, title, narrative, coverage_json,
                recall_files_json, outcome_excerpt, created_at_ms, revoked
             FROM current_episodes WHERE workspace_id = ?1 {filter}",
        )).map_err(|e| MemoryError(e.to_string()))?;
        let rows = stmt
            .query_map(parameters, |row| {
                let coverage_json: String = row.get(5)?;
                let files_json: String = row.get(6)?;
                Ok(Episode {
                    id: row.get(0)?,
                    workspace_id: row.get(1)?,
                    session_root_run_id: row.get(2)?,
                    title: row.get(3)?,
                    narrative: row.get(4)?,
                    coverage: serde_json::from_str(&coverage_json).unwrap_or_default(),
                    files_changed: serde_json::from_str(&files_json).unwrap_or_default(),
                    outcome_excerpt: row.get(7)?,
                    created_at_ms: row.get(8)?,
                    revoked: row.get::<_, i64>(9)? != 0,
                })
            })
            .map_err(|e| MemoryError(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| MemoryError(e.to_string()))
    }
}

#[cfg(test)]
mod recall_tests {
    use std::sync::Arc;

    use mens0_contract::{CoverageRef, RecallCue};
    use mens0_ports::MemoryRepository;
    use mens0_service::MemoryEngine;

    use super::*;
    use crate::SqliteMemoryStore;

    #[test]
    fn recall_finds_older_sessions_by_outcome_file_or_recording_date() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("memory.db");
        let store = Arc::new(SqliteMemoryStore::open(&path).unwrap());
        let mut snapshot = CommitSessionRequest {
            workspace_id: "workspace".into(),
            session_root_run_id: "older-root".into(),
            title: "Earlier coding session".into(),
            narrative: "Implementation completed".into(),
            coverage: vec![],
            files_changed: vec!["src/ledger.rs".into()],
            outcome_excerpt: "账本对账失败时保留原有凭证".into(),
            digest_line: None,
        };
        let expected = store.insert_episode(&snapshot).unwrap();
        let conn = Connection::open(&path).unwrap();
        conn.execute(
            "UPDATE episodes SET created_at_ms = ?2 WHERE id = ?1",
            params![expected, 1_706_745_600_000_i64], // 2024-02-01 00:00 UTC
        ).unwrap();
        snapshot.title = "Routine session".into();
        snapshot.narrative = "Updated UI".into();
        snapshot.files_changed = vec!["src/screen.rs".into()];
        snapshot.outcome_excerpt.clear();
        for index in 0..215 {
            snapshot.session_root_run_id = format!("current-{index}");
            store.insert_episode(&snapshot).unwrap();
        }
        assert!(store.list_episodes_active("workspace", 200).unwrap()
            .iter().all(|episode| episode.id != expected));

        let engine = MemoryEngine::new(store, Default::default());
        let mut cue = RecallCue {
            workspace_id: "workspace".into(),
            user_prompt: "账本对账时凭证怎么处理".into(),
            active_coverage: Vec::new(),
        };
        assert_eq!(engine.recall(&cue).unwrap().episodes[0].id, expected);
        cue.user_prompt = "怎么处理".into();
        cue.active_coverage.push(CoverageRef {
            path: "src/ledger.rs".into(), start_line: 3, end_line: 9,
        });
        assert_eq!(engine.recall(&cue).unwrap().episodes[0].id, expected);
        cue.active_coverage.clear();
        cue.user_prompt = "2024-02-01 做了什么".into();
        let episodes = engine.recall(&cue).unwrap().episodes;
        assert_eq!(episodes.len(), 1);
        assert_eq!(episodes[0].id, expected);
    }
}
