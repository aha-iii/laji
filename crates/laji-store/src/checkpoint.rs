//! [`CheckpointStore`] 的 SQLite 实现（与 `SessionStore` 共用 `state.db` 连接）。
//!
//! 表结构见 `migrations/004_checkpoints.sql`。内容按 sha256 去重进 `checkpoint_blobs`；
//! 同一 `(checkpoint_id, rel_path)` 第二次 `snapshot` 通过 `INSERT OR IGNORE` 变成 no-op，
//! 保证 checkpoint 记录的是 Run **开始前**的状态。

use std::path::Path;

use laji_core::{
    AgentError, AgentResult, CheckpointInfo, CheckpointStore, SnapshotEntry, SnapshotState,
    MAX_SNAPSHOT_BYTES,
};
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::{now_ms, store_err, SqliteStore};

/// `checkpoint_files.state` 的持久化编码；已发布值不改。
const STATE_CONTENT: i64 = 1;
const STATE_ABSENT: i64 = 2;
const STATE_TOO_LARGE: i64 = 3;

impl CheckpointStore for SqliteStore {
    fn begin(&self, run_id: &str, workspace_root: &Path, label: &str) -> AgentResult<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO checkpoints (checkpoint_id, run_id, workspace_root, label, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                id,
                run_id,
                workspace_root.to_string_lossy(),
                label,
                now_ms()
            ],
        )
        .map_err(store_err)?;
        Ok(id)
    }

    fn snapshot(
        &self,
        checkpoint_id: &str,
        rel_path: &str,
        content: Option<&[u8]>,
    ) -> AgentResult<()> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(store_err)?;
        // 先确认 checkpoint 存在：外键在内存库 / 未开 PRAGMA 时不生效，这里显式校验。
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM checkpoints WHERE checkpoint_id = ?1",
                params![checkpoint_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(store_err)?;
        if exists.is_none() {
            return Err(AgentError::Store(format!(
                "checkpoint not found: {checkpoint_id}"
            )));
        }
        // 已有快照：直接返回，避免为被忽略的行写入孤儿 blob。
        let already: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM checkpoint_files WHERE checkpoint_id = ?1 AND rel_path = ?2",
                params![checkpoint_id, rel_path],
                |r| r.get(0),
            )
            .optional()
            .map_err(store_err)?;
        if already.is_some() {
            return Ok(());
        }
        let (state, blob_sha, size): (i64, Option<String>, i64) = match content {
            None => (STATE_ABSENT, None, 0),
            Some(bytes) if bytes.len() > MAX_SNAPSHOT_BYTES => {
                (STATE_TOO_LARGE, None, bytes.len() as i64)
            }
            Some(bytes) => {
                let sha = hex(&Sha256::digest(bytes));
                tx.execute(
                    "INSERT OR IGNORE INTO checkpoint_blobs (sha256, size, content) VALUES (?1, ?2, ?3)",
                    params![sha, bytes.len() as i64, bytes],
                )
                .map_err(store_err)?;
                (STATE_CONTENT, Some(sha), bytes.len() as i64)
            }
        };
        tx.execute(
            "INSERT OR IGNORE INTO checkpoint_files (checkpoint_id, rel_path, state, blob_sha, size)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![checkpoint_id, rel_path, state, blob_sha, size],
        )
        .map_err(store_err)?;
        tx.commit().map_err(store_err)
    }

    fn get(&self, checkpoint_id: &str) -> AgentResult<CheckpointInfo> {
        let conn = self.lock()?;
        conn.query_row(
            &format!("{CHECKPOINT_SELECT} WHERE c.checkpoint_id = ?1"),
            params![checkpoint_id],
            map_checkpoint_row,
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => {
                AgentError::Other(format!("checkpoint not found: {checkpoint_id}"))
            }
            other => store_err(other),
        })
    }

    fn list(&self, run_id: &str) -> AgentResult<Vec<CheckpointInfo>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "{CHECKPOINT_SELECT} WHERE c.run_id = ?1 ORDER BY c.created_at_ms ASC, c.checkpoint_id ASC"
            ))
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![run_id], map_checkpoint_row)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn entries(&self, checkpoint_id: &str) -> AgentResult<Vec<SnapshotEntry>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "{ENTRY_SELECT} WHERE f.checkpoint_id = ?1 ORDER BY f.rel_path ASC"
            ))
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![checkpoint_id], map_entry_row)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn entry(&self, checkpoint_id: &str, rel_path: &str) -> AgentResult<Option<SnapshotEntry>> {
        let conn = self.lock()?;
        conn.query_row(
            &format!("{ENTRY_SELECT} WHERE f.checkpoint_id = ?1 AND f.rel_path = ?2"),
            params![checkpoint_id, rel_path],
            map_entry_row,
        )
        .optional()
        .map_err(store_err)
    }
}

/// `checkpoint_files` 行 + 关联 blob；`WHERE` 由调用方拼接。
const ENTRY_SELECT: &str = "SELECT f.rel_path, f.state, f.size, b.content
     FROM checkpoint_files f LEFT JOIN checkpoint_blobs b ON b.sha256 = f.blob_sha";

fn map_entry_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SnapshotEntry> {
    let rel_path: String = row.get(0)?;
    let state: i64 = row.get(1)?;
    let size: i64 = row.get(2)?;
    let content: Option<Vec<u8>> = row.get(3)?;
    let state = match (state, content) {
        (STATE_CONTENT, Some(bytes)) => SnapshotState::Content(bytes),
        (STATE_ABSENT, _) => SnapshotState::Absent,
        (STATE_TOO_LARGE, _) => SnapshotState::TooLarge {
            size: size.max(0) as u64,
        },
        // content 状态却找不到 blob：数据损坏；按 too_large 处理让 restore 跳过并报告，
        // 而不是把文件写成空。
        (_, None) => SnapshotState::TooLarge {
            size: size.max(0) as u64,
        },
        (other, _) => {
            return Err(rusqlite::Error::IntegralValueOutOfRange(1, other));
        }
    };
    Ok(SnapshotEntry { rel_path, state })
}

const CHECKPOINT_SELECT: &str =
    "SELECT c.checkpoint_id, c.run_id, c.workspace_root, c.label, c.created_at_ms,
        (SELECT COUNT(*) FROM checkpoint_files f WHERE f.checkpoint_id = c.checkpoint_id)
     FROM checkpoints c";

fn map_checkpoint_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CheckpointInfo> {
    Ok(CheckpointInfo {
        checkpoint_id: row.get(0)?,
        run_id: row.get(1)?,
        workspace_root: row.get(2)?,
        label: row.get(3)?,
        created_at_ms: row.get(4)?,
        file_count: row.get::<_, i64>(5)?.max(0) as u32,
    })
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{ApprovalMode, ModelConfig, RunBudget, RunRecord, RunStatus, SessionStore};
    use std::path::PathBuf;

    fn store_with_run(run_id: &str) -> SqliteStore {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store
            .create_run(&RunRecord {
                run_id: run_id.into(),
                workspace_root: PathBuf::from("/tmp/ws"),
                user_prompt: "p".into(),
                mode: 1,
                status: RunStatus::Created,
                created_at_ms: 1,
                updated_at_ms: 1,
                budget: RunBudget::default(),
                model: ModelConfig::direct("x", "y", ""),
                parent_run_id: None,
                fork_from_run_id: None,
                approval_mode: ApprovalMode::Ask,
                kind: laji_core::RunKind::Root,
                todos: Vec::new(),
                preset: None,
                tool_surface: laji_core::ToolSurface::Code,
                expert: String::new(),
                schedule_job_id: None,
                sandbox_policy: laji_core::SandboxPolicy::Unspecified,
            })
            .unwrap();
        store
    }

    #[test]
    fn snapshot_keeps_first_state_and_dedups_blobs() {
        let store = store_with_run("r1");
        let cp = store
            .begin("r1", Path::new("/tmp/ws"), "first 60 chars")
            .unwrap();
        store.snapshot(&cp, "a.txt", Some(b"v1")).unwrap();
        store.snapshot(&cp, "a.txt", Some(b"v2")).unwrap(); // no-op
        store.snapshot(&cp, "b.txt", Some(b"v1")).unwrap(); // 同内容，blob 去重
        store.snapshot(&cp, "new.txt", None).unwrap();

        let entries = store.entries(&cp).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].rel_path, "a.txt");
        assert_eq!(entries[0].state, SnapshotState::Content(b"v1".to_vec()));
        assert_eq!(entries[2].state, SnapshotState::Absent);

        let conn = store.lock().unwrap();
        let blobs: i64 = conn
            .query_row("SELECT COUNT(*) FROM checkpoint_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blobs, 1);
        drop(conn);

        let info = store.get(&cp).unwrap();
        assert_eq!(info.file_count, 3);
        assert_eq!(info.label, "first 60 chars");
        assert_eq!(info.run_id, "r1");
        assert_eq!(store.list("r1").unwrap().len(), 1);
        assert!(store.list("other").unwrap().is_empty());
    }

    #[test]
    fn oversized_content_is_recorded_as_too_large_without_blob() {
        let store = store_with_run("r1");
        let cp = store.begin("r1", Path::new("/tmp/ws"), "l").unwrap();
        let big = vec![0u8; MAX_SNAPSHOT_BYTES + 1];
        store.snapshot(&cp, "big.bin", Some(&big)).unwrap();
        let entries = store.entries(&cp).unwrap();
        assert_eq!(
            entries[0].state,
            SnapshotState::TooLarge {
                size: (MAX_SNAPSHOT_BYTES + 1) as u64
            }
        );
        let conn = store.lock().unwrap();
        let blobs: i64 = conn
            .query_row("SELECT COUNT(*) FROM checkpoint_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blobs, 0);
    }

    #[test]
    fn unknown_checkpoint_is_rejected() {
        let store = store_with_run("r1");
        assert!(store.snapshot("nope", "a", None).is_err());
        assert!(store.get("nope").is_err());
        assert!(store.entries("nope").unwrap().is_empty());
        assert_eq!(store.entry("nope", "a").unwrap(), None);
    }

    #[test]
    fn entry_returns_single_path_state() {
        let store = store_with_run("r1");
        let cp = store.begin("r1", Path::new("/tmp/ws"), "l").unwrap();
        store.snapshot(&cp, "src/a.rs", Some(b"before")).unwrap();
        store.snapshot(&cp, "src/new.rs", None).unwrap();
        let big = vec![1u8; MAX_SNAPSHOT_BYTES + 1];
        store.snapshot(&cp, "big.bin", Some(&big)).unwrap();

        let a = store.entry(&cp, "src/a.rs").unwrap().unwrap();
        assert_eq!(a.rel_path, "src/a.rs");
        assert_eq!(a.state, SnapshotState::Content(b"before".to_vec()));
        assert_eq!(
            store.entry(&cp, "src/new.rs").unwrap().unwrap().state,
            SnapshotState::Absent
        );
        assert_eq!(
            store.entry(&cp, "big.bin").unwrap().unwrap().state,
            SnapshotState::TooLarge {
                size: (MAX_SNAPSHOT_BYTES + 1) as u64
            }
        );
        // 未快照的路径与大小写 / 分隔符不同的路径都不是同一条目。
        assert_eq!(store.entry(&cp, "src/b.rs").unwrap(), None);
        assert_eq!(store.entry(&cp, "src\\a.rs").unwrap(), None);
    }
}
