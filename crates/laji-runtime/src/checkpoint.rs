//! Run 级 checkpoint 生命周期：标签、变更聚合、事件映射、restore 前置校验。
//!
//! 快照与写盘细节在 `laji-edit`；这里只负责把它接进 Loop 与 gRPC 面。

use std::collections::BTreeMap;

use laji_core::{
    AgentError, AgentResult, CheckpointStore, FileChange, FileChangeKind, SessionStore,
};
use laji_edit::{restore_checkpoint, RestoreReport};
use laji_protocol::v1::{
    FileChange as ProtoFileChange, FileChangeKind as ProtoFileChangeKind, FilesChanged,
};

/// checkpoint 标签取 user prompt 的前 N 个字符（按 char 计，避免切坏 UTF-8）。
pub const CHECKPOINT_LABEL_CHARS: usize = 60;

pub fn checkpoint_label(user_prompt: &str) -> String {
    let single_line = user_prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut label: String = single_line.chars().take(CHECKPOINT_LABEL_CHARS).collect();
    if single_line.chars().count() > CHECKPOINT_LABEL_CHARS {
        label.push('…');
    }
    label
}

/// 把一个 Run 内的多次变更按路径合并成最终视图：
/// - 行数累加；
/// - 先 created 后 modified 仍是 created；任何序列以 deleted 结束即 deleted；
///   created 后 deleted 的文件从结果中移除（净效果为无变化）；
/// - rename 之后对新路径的修改归到新路径。
pub fn aggregate_changes(changes: &[FileChange]) -> Vec<FileChange> {
    let mut by_path: BTreeMap<String, FileChange> = BTreeMap::new();
    for c in changes {
        match by_path.get_mut(&c.path) {
            None => {
                by_path.insert(c.path.clone(), c.clone());
            }
            Some(prev) => {
                prev.added_lines += c.added_lines;
                prev.removed_lines += c.removed_lines;
                prev.kind = match (prev.kind, c.kind) {
                    (FileChangeKind::Created, FileChangeKind::Deleted) => {
                        by_path.remove(&c.path);
                        continue;
                    }
                    (FileChangeKind::Created, _) => FileChangeKind::Created,
                    (FileChangeKind::Renamed, FileChangeKind::Deleted) => FileChangeKind::Deleted,
                    (FileChangeKind::Renamed, _) => FileChangeKind::Renamed,
                    (_, FileChangeKind::Deleted) => FileChangeKind::Deleted,
                    (FileChangeKind::Deleted, FileChangeKind::Created) => FileChangeKind::Modified,
                    (_, k) => k,
                };
            }
        }
    }
    by_path.into_values().collect()
}

pub fn to_proto_kind(kind: FileChangeKind) -> ProtoFileChangeKind {
    match kind {
        FileChangeKind::Created => ProtoFileChangeKind::Created,
        FileChangeKind::Modified => ProtoFileChangeKind::Modified,
        FileChangeKind::Deleted => ProtoFileChangeKind::Deleted,
        FileChangeKind::Renamed => ProtoFileChangeKind::Renamed,
    }
}

pub fn to_proto_change(c: &FileChange) -> ProtoFileChange {
    ProtoFileChange {
        path: c.path.clone(),
        kind: to_proto_kind(c.kind) as i32,
        added_lines: c.added_lines,
        removed_lines: c.removed_lines,
        previous_path: c.previous_path.clone().unwrap_or_default(),
    }
}

pub fn files_changed_event(
    checkpoint_id: &str,
    changes: &[FileChange],
    is_summary: bool,
) -> FilesChanged {
    FilesChanged {
        checkpoint_id: checkpoint_id.to_string(),
        files: changes.iter().map(to_proto_change).collect(),
        is_summary,
    }
}

/// gRPC `RestoreCheckpoint` 的领域实现：
/// 1. checkpoint 所属 Run 必须已终结（正在写文件的 Run 不能被回滚）；
/// 2. 同一 workspace 不能有未终结的 Run（否则回滚与它的写入交错）；
/// 3. 交给 edit crate 执行，回滚前先建 undo checkpoint。
pub fn restore_for_terminal_run(
    store: &dyn SessionStore,
    checkpoints: &dyn CheckpointStore,
    checkpoint_id: &str,
) -> AgentResult<RestoreReport> {
    let info = checkpoints.get(checkpoint_id)?;
    let run = store.get_run(&info.run_id)?;
    if !run.status.is_terminal() {
        return Err(AgentError::Other(format!(
            "run {} is still {:?}; wait for it to finish or cancel it before restoring",
            run.run_id, run.status
        )));
    }
    if let Some(active) = store
        .list_unfinished_runs()?
        .into_iter()
        .find(|r| r.workspace_root.to_string_lossy() == info.workspace_root)
    {
        return Err(AgentError::Other(format!(
            "run {} is still {:?} in the same workspace; restoring now would race with its writes",
            active.run_id, active.status
        )));
    }
    restore_checkpoint(checkpoints, checkpoint_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ch(path: &str, kind: FileChangeKind, add: u32, del: u32) -> FileChange {
        FileChange {
            path: path.into(),
            kind,
            added_lines: add,
            removed_lines: del,
            previous_path: None,
        }
    }

    #[test]
    fn label_is_single_line_and_capped() {
        assert_eq!(checkpoint_label("fix\n  the   bug"), "fix the bug");
        let long = "x".repeat(100);
        let l = checkpoint_label(&long);
        assert_eq!(l.chars().count(), CHECKPOINT_LABEL_CHARS + 1);
        assert!(l.ends_with('…'));
    }

    #[test]
    fn aggregate_merges_by_path() {
        let agg = aggregate_changes(&[
            ch("a", FileChangeKind::Modified, 1, 1),
            ch("a", FileChangeKind::Modified, 2, 0),
            ch("b", FileChangeKind::Created, 5, 0),
            ch("b", FileChangeKind::Modified, 1, 1),
            ch("c", FileChangeKind::Created, 3, 0),
            ch("c", FileChangeKind::Deleted, 0, 3),
            ch("d", FileChangeKind::Modified, 1, 0),
            ch("d", FileChangeKind::Deleted, 0, 9),
        ]);
        let view: Vec<(String, FileChangeKind, u32, u32)> = agg
            .iter()
            .map(|c| (c.path.clone(), c.kind, c.added_lines, c.removed_lines))
            .collect();
        assert_eq!(
            view,
            vec![
                ("a".into(), FileChangeKind::Modified, 3, 1),
                ("b".into(), FileChangeKind::Created, 6, 1),
                ("d".into(), FileChangeKind::Deleted, 1, 9),
            ]
        );
    }
}
