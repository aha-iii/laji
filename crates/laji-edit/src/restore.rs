//! Checkpoint 回滚：把 checkpoint 记录的「修改前状态」写回工作区。
//!
//! 回滚本身也是一次批量写入，因此**先**为当前状态建一个新的 checkpoint
//! （标签 `undo: restore <id>`）再动文件，保证「撤销回滚」同样可行。
//! 逐文件尽最大努力：单个文件失败不阻止其它文件，全部结果在报告里。

use std::path::{Path, PathBuf};

use laji_core::{resolve_in_workspace, AgentError, AgentResult, CheckpointStore, SnapshotState};
use serde::{Deserialize, Serialize};

use crate::fs_util::{atomic_write, read_optional};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RestoreStatus {
    /// 内容已写回修改前版本。
    Restored,
    /// 修改前不存在，当前文件已删除。
    Deleted,
    /// 快照时超过大小上限未保存内容，本次未触碰。
    Skipped,
    /// 写回失败（原因见 `detail`）。
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoredFile {
    pub path: String,
    pub status: RestoreStatus,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreReport {
    pub checkpoint_id: String,
    /// 回滚前当前状态的快照；对它再执行 restore 即撤销本次回滚。
    pub undo_checkpoint_id: String,
    pub files: Vec<RestoredFile>,
}

impl RestoreReport {
    pub fn failed_count(&self) -> usize {
        self.files
            .iter()
            .filter(|f| f.status == RestoreStatus::Failed)
            .count()
    }
}

/// 把 `checkpoint_id` 的全部条目写回其 `workspace_root`。
///
/// 调用方（runtime）负责前置校验：Run 已终结、没有并发 Run 正在改同一工作区。
/// 工作区目录不存在时返回 `InvalidWorkspace`，不建新的 undo checkpoint。
pub fn restore_checkpoint(
    store: &dyn CheckpointStore,
    checkpoint_id: &str,
) -> AgentResult<RestoreReport> {
    let info = store.get(checkpoint_id)?;
    let workspace = PathBuf::from(&info.workspace_root);
    if !workspace.is_dir() {
        return Err(AgentError::InvalidWorkspace(format!(
            "workspace {} no longer exists",
            info.workspace_root
        )));
    }
    let entries = store.entries(checkpoint_id)?;
    let undo_id = store.begin(
        &info.run_id,
        &workspace,
        &format!("undo: restore {checkpoint_id}"),
    )?;

    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        let (status, detail) =
            match restore_entry(store, &undo_id, &workspace, &entry.rel_path, &entry.state) {
                Ok(ok) => ok,
                Err(e) => (RestoreStatus::Failed, e),
            };
        files.push(RestoredFile {
            path: entry.rel_path,
            status,
            detail,
        });
    }
    Ok(RestoreReport {
        checkpoint_id: checkpoint_id.to_string(),
        undo_checkpoint_id: undo_id,
        files,
    })
}

fn restore_entry(
    store: &dyn CheckpointStore,
    undo_id: &str,
    workspace: &Path,
    rel_path: &str,
    state: &SnapshotState,
) -> Result<(RestoreStatus, String), String> {
    if let SnapshotState::TooLarge { size } = state {
        return Ok((
            RestoreStatus::Skipped,
            format!("not snapshotted (size {size} bytes exceeds limit); left as is"),
        ));
    }
    let abs = resolve_in_workspace(workspace, rel_path).map_err(|e| e.to_string())?;
    let current = read_optional(&abs).map_err(|e| format!("cannot read current file: {e}"))?;
    // 先记录当前状态到 undo checkpoint，再动文件；快照失败则不改这个文件。
    store
        .snapshot(undo_id, rel_path, current.as_deref())
        .map_err(|e| format!("undo snapshot failed: {e}"))?;
    match state {
        SnapshotState::Content(bytes) => {
            if let Some(parent) = abs.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("cannot create dirs: {e}"))?;
            }
            atomic_write(&abs, bytes).map_err(|e| format!("cannot write: {e}"))?;
            Ok((RestoreStatus::Restored, String::new()))
        }
        SnapshotState::Absent => {
            if current.is_some() {
                std::fs::remove_file(&abs).map_err(|e| format!("cannot delete: {e}"))?;
                Ok((RestoreStatus::Deleted, String::new()))
            } else {
                Ok((RestoreStatus::Deleted, "already absent".into()))
            }
        }
        SnapshotState::TooLarge { .. } => unreachable!("handled above"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{CheckpointInfo, SnapshotEntry, CURRENT_RUN};
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// 内存 CheckpointStore：只用于验证 restore / apply 与 Port 的交互协议。
    #[derive(Default)]
    pub(crate) struct MemStore {
        inner: Mutex<Mem>,
    }

    #[derive(Default)]
    struct Mem {
        next: u32,
        checkpoints: BTreeMap<String, CheckpointInfo>,
        entries: BTreeMap<String, BTreeMap<String, SnapshotState>>,
    }

    impl CheckpointStore for MemStore {
        fn begin(&self, run_id: &str, workspace_root: &Path, label: &str) -> AgentResult<String> {
            let mut m = self.inner.lock().unwrap();
            m.next += 1;
            let seq = m.next;
            let id = format!("cp{seq}");
            m.checkpoints.insert(
                id.clone(),
                CheckpointInfo {
                    checkpoint_id: id.clone(),
                    run_id: run_id.into(),
                    workspace_root: workspace_root.to_string_lossy().into(),
                    label: label.into(),
                    created_at_ms: seq as i64,
                    file_count: 0,
                },
            );
            Ok(id)
        }

        fn snapshot(
            &self,
            checkpoint_id: &str,
            rel_path: &str,
            content: Option<&[u8]>,
        ) -> AgentResult<()> {
            let mut m = self.inner.lock().unwrap();
            let state = match content {
                Some(b) if b.len() > laji_core::MAX_SNAPSHOT_BYTES => SnapshotState::TooLarge {
                    size: b.len() as u64,
                },
                Some(b) => SnapshotState::Content(b.to_vec()),
                None => SnapshotState::Absent,
            };
            m.entries
                .entry(checkpoint_id.into())
                .or_default()
                .entry(rel_path.into())
                .or_insert(state);
            Ok(())
        }

        fn get(&self, checkpoint_id: &str) -> AgentResult<CheckpointInfo> {
            let m = self.inner.lock().unwrap();
            let mut info = m.checkpoints.get(checkpoint_id).cloned().ok_or_else(|| {
                AgentError::Other(format!("checkpoint not found: {checkpoint_id}"))
            })?;
            info.file_count = m.entries.get(checkpoint_id).map(|e| e.len()).unwrap_or(0) as u32;
            Ok(info)
        }

        fn list(&self, run_id: &str) -> AgentResult<Vec<CheckpointInfo>> {
            let m = self.inner.lock().unwrap();
            Ok(m.checkpoints
                .values()
                .filter(|c| c.run_id == run_id)
                .cloned()
                .collect())
        }

        fn entries(&self, checkpoint_id: &str) -> AgentResult<Vec<SnapshotEntry>> {
            let m = self.inner.lock().unwrap();
            Ok(m.entries
                .get(checkpoint_id)
                .map(|e| {
                    e.iter()
                        .map(|(p, s)| SnapshotEntry {
                            rel_path: p.clone(),
                            state: s.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default())
        }
    }

    fn ws() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("a.txt"), "orig\n").unwrap();
        std::fs::write(tmp.path().join("gone.txt"), "bye\n").unwrap();
        let root = tmp.path().canonicalize().unwrap();
        (tmp, root)
    }

    #[tokio::test]
    async fn apply_under_run_context_snapshots_then_restore_reverts_and_is_undoable() {
        use crate::patchset::{FileOp, Hunk, PatchSet};
        use std::sync::Arc;

        let (_t, root) = ws();
        let store = Arc::new(MemStore::default());
        let cp = store.begin("run1", &root, "label").unwrap();
        let ctx = laji_core::RunContext::new("run1".into(), cp.clone(), store.clone());

        let ps = PatchSet {
            ops: vec![
                FileOp::Replace {
                    path: "a.txt".into(),
                    hunks: vec![Hunk {
                        old: "orig".into(),
                        new: "changed".into(),
                        replace_all: false,
                    }],
                },
                FileOp::Create {
                    path: "new.txt".into(),
                    content: "fresh\n".into(),
                    overwrite: false,
                },
                FileOp::Delete {
                    path: "gone.txt".into(),
                },
            ],
        };
        let applied = CURRENT_RUN
            .scope(ctx.clone(), async { ps.plan_and_apply(&root) })
            .await
            .unwrap();
        assert_eq!(applied.checkpoint_id.as_deref(), Some(cp.as_str()));
        assert_eq!(ctx.take_changes().len(), 3);

        // 同一 Run 内再改一次 a.txt：checkpoint 仍保留最初内容。
        let again = PatchSet {
            ops: vec![FileOp::Replace {
                path: "a.txt".into(),
                hunks: vec![Hunk {
                    old: "changed".into(),
                    new: "changed twice".into(),
                    replace_all: false,
                }],
            }],
        };
        CURRENT_RUN
            .scope(ctx.clone(), async { again.plan_and_apply(&root) })
            .await
            .unwrap();
        assert_eq!(store.get(&cp).unwrap().file_count, 3);

        let report = restore_checkpoint(store.as_ref(), &cp).unwrap();
        assert_eq!(report.failed_count(), 0, "{report:?}");
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "orig\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("gone.txt")).unwrap(),
            "bye\n"
        );
        assert!(!root.join("new.txt").exists());
        let statuses: Vec<_> = report
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status))
            .collect();
        assert_eq!(
            statuses,
            vec![
                ("a.txt", RestoreStatus::Restored),
                ("gone.txt", RestoreStatus::Restored),
                ("new.txt", RestoreStatus::Deleted),
            ]
        );

        // undo：把回滚前状态再写回去。
        let undo = restore_checkpoint(store.as_ref(), &report.undo_checkpoint_id).unwrap();
        assert_eq!(undo.failed_count(), 0, "{undo:?}");
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "changed twice\n"
        );
        assert!(!root.join("gone.txt").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("new.txt")).unwrap(),
            "fresh\n"
        );
    }

    #[test]
    fn too_large_entries_are_skipped_and_reported() {
        let (_t, root) = ws();
        let store = MemStore::default();
        let cp = store.begin("r", &root, "l").unwrap();
        let big = vec![b'x'; laji_core::MAX_SNAPSHOT_BYTES + 1];
        store.snapshot(&cp, "a.txt", Some(&big)).unwrap();
        let report = restore_checkpoint(&store, &cp).unwrap();
        assert_eq!(report.files[0].status, RestoreStatus::Skipped);
        assert!(report.files[0].detail.contains("exceeds limit"));
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "orig\n"
        );
    }

    #[test]
    fn missing_workspace_is_an_error_without_undo_checkpoint() {
        let store = MemStore::default();
        let cp = store
            .begin("r", Path::new("/nonexistent-nerve-ws-xyz"), "l")
            .unwrap();
        let err = restore_checkpoint(&store, &cp).unwrap_err();
        assert!(matches!(err, AgentError::InvalidWorkspace(_)));
        assert_eq!(store.list("r").unwrap().len(), 1);
    }
}
