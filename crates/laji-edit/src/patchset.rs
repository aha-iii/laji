//! 多文件 PatchSet 事务：`plan`（纯内存校验）→ `apply`（快照 → 原子写 → 失败回滚）。
//!
//! 不变量：
//! - `plan` 不写盘；任一 op 失败整体失败并返回**全部**错误，模型一次就能修完。
//! - `apply` 先把所有受影响文件的修改前内容快照进当前 Run 的 checkpoint（若有），
//!   再逐文件原子写入；中途失败用内存里的修改前内容回滚已写文件，尽最大努力并报告未能回滚项。
//! - 同一 PatchSet 内一个路径只能出现一次（含 rename 的 from / to），避免顺序语义歧义。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use laji_core::{
    current_run, relative_to_workspace, resolve_write_path, AgentError, FileChange, FileChangeKind,
    RunContext,
};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::diff;
use crate::fs_util::{
    atomic_create, atomic_write_checked, looks_binary, read_optional, rename_to_vacant,
};
use crate::fuzzy;

/// 一处 search/replace。`old` 须在文件中唯一（或 `replace_all`）；精确匹配失败时
/// 依次走 [`fuzzy`] 的回退策略，命中时在结果 notes 里说明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hunk {
    pub old: String,
    pub new: String,
    /// 为 true 时替换所有**精确**出现；模糊回退仍要求唯一。
    #[serde(default)]
    pub replace_all: bool,
}

/// 单文件操作。JSON 形态：`{"op":"replace","path":..,"hunks":[..]}` 等。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FileOp {
    /// 对已存在的文本文件做 hunk 替换。
    Replace { path: String, hunks: Vec<Hunk> },
    /// 新建文件（父目录自动创建）。目标已存在时须 `overwrite=true`，否则报错。
    Create {
        path: String,
        content: String,
        #[serde(default)]
        overwrite: bool,
    },
    /// 删除已存在的文件（不删目录）。
    Delete { path: String },
    /// 移动 / 重命名；`to` 不得已存在。
    Rename { from: String, to: String },
}

impl FileOp {
    /// 用于错误信息与去重展示的主路径。
    pub fn primary_path(&self) -> &str {
        match self {
            Self::Replace { path, .. } | Self::Create { path, .. } | Self::Delete { path } => path,
            Self::Rename { to, .. } => to,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchSet {
    pub ops: Vec<FileOp>,
}

/// 某条 op 的校验失败。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpError {
    pub index: usize,
    pub path: String,
    pub message: String,
    /// 路径试图逃出 workspace：调用方应按 `AgentError::PathEscape` 上报，与普通参数错误区分。
    pub path_escape: bool,
}

/// `plan` 失败：包含每条失败 op 的原因；没有任何文件被改动。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanError {
    pub errors: Vec<OpError>,
}

impl PlanError {
    /// 任一 op 越界时返回其信息。
    pub fn path_escape(&self) -> Option<&OpError> {
        self.errors.iter().find(|e| e.path_escape)
    }
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(f, "patch rejected; no files were changed:")?;
        for e in &self.errors {
            writeln!(f, "  op {} ({}): {}", e.index, e.path, e.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for PlanError {}

/// 一份已通过校验、可直接落盘的单文件计划。
#[derive(Debug, Clone)]
pub struct PlannedFile {
    pub op_index: usize,
    pub kind: FileChangeKind,
    /// 相对 workspace 的归一化路径（`/` 分隔），也是 checkpoint 里的键。
    pub rel_path: String,
    pub abs_path: PathBuf,
    /// rename 的原路径。
    pub previous_rel: Option<String>,
    pub previous_abs: Option<PathBuf>,
    /// 修改前内容；`None` = 原不存在。
    pub before: Option<Vec<u8>>,
    /// 修改后内容；`None` = 删除。rename 时与 `before` 相同。
    pub after: Option<Vec<u8>>,
    /// 模糊匹配等需要告知模型 / 审批者的说明。
    pub notes: Vec<String>,
}

impl PlannedFile {
    /// 内容与位置都不变：apply 时跳过，不快照、不记变更。
    pub fn is_noop(&self) -> bool {
        self.kind != FileChangeKind::Renamed && self.before == self.after
    }

    /// `(added, removed)`；二进制内容按 0 计。
    pub fn line_counts(&self) -> (u32, u32) {
        let text = |b: &Option<Vec<u8>>| -> Option<String> {
            match b {
                Some(bytes) if !looks_binary(bytes) => Some(String::from_utf8_lossy(bytes).into()),
                Some(_) => None,
                None => Some(String::new()),
            }
        };
        match (text(&self.before), text(&self.after)) {
            (Some(a), Some(b)) => diff::line_counts(&a, &b),
            _ => (0, 0),
        }
    }

    /// 本文件的 unified diff（二进制给出摘要行）。
    pub fn unified_diff(&self) -> String {
        let as_text = |b: &Option<Vec<u8>>| -> Result<Option<String>, usize> {
            match b {
                None => Ok(None),
                Some(bytes) if looks_binary(bytes) => Err(bytes.len()),
                Some(bytes) => Ok(Some(String::from_utf8_lossy(bytes).into_owned())),
            }
        };
        let old_path = self.previous_rel.as_deref().unwrap_or(&self.rel_path);
        match (as_text(&self.before), as_text(&self.after)) {
            (Ok(old), Ok(new)) => {
                if self.kind == FileChangeKind::Renamed && old == new {
                    return format!("rename {old_path} -> {}\n", self.rel_path);
                }
                diff::unified_full(old_path, &self.rel_path, old.as_deref(), new.as_deref())
            }
            (Err(n), _) | (_, Err(n)) => format!(
                "{} {} (binary, {n} bytes; no text diff)\n",
                kind_verb(self.kind),
                self.rel_path
            ),
        }
    }
}

/// 已校验的 PatchSet。
#[derive(Debug, Clone)]
pub struct Planned {
    pub workspace: PathBuf,
    pub files: Vec<PlannedFile>,
}

impl Planned {
    pub fn has_changes(&self) -> bool {
        self.files.iter().any(|f| !f.is_noop())
    }

    /// 全部文件的 diff 拼接（审批预览）。
    pub fn unified_diff(&self) -> String {
        let mut out = String::new();
        for f in &self.files {
            if f.is_noop() {
                out.push_str(&format!("{} (no changes)\n", f.rel_path));
                continue;
            }
            out.push_str(&f.unified_diff());
            for n in &f.notes {
                out.push_str(&format!("# note: {n}\n"));
            }
        }
        out
    }
}

/// apply 后的单文件结果。
#[derive(Debug, Clone)]
pub struct AppliedFile {
    pub change: FileChange,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Applied {
    pub files: Vec<AppliedFile>,
    /// 无改动的文件（`before == after`）。
    pub unchanged: Vec<String>,
    /// 快照所用 checkpoint；不在 Run 上下文中时为 None。
    pub checkpoint_id: Option<String>,
}

impl Applied {
    /// 回灌模型的逐文件摘要。
    pub fn summary(&self) -> String {
        let mut out = String::new();
        for f in &self.files {
            let c = &f.change;
            match c.kind {
                FileChangeKind::Renamed => out.push_str(&format!(
                    "renamed {} -> {}",
                    c.previous_path.as_deref().unwrap_or("?"),
                    c.path
                )),
                kind => out.push_str(&format!("{} {}", kind_verb(kind), c.path)),
            }
            if c.added_lines > 0 || c.removed_lines > 0 {
                out.push_str(&format!(" (+{} -{})", c.added_lines, c.removed_lines));
            }
            out.push('\n');
            for n in &f.notes {
                out.push_str(&format!("  note: {n}\n"));
            }
        }
        for p in &self.unchanged {
            out.push_str(&format!("{p} unchanged (old and new identical)\n"));
        }
        out
    }
}

/// apply 中途失败。`rolled_back` 为已成功恢复原状的文件；`rollback_failed` 为未能恢复的
/// 文件与原因——此时工作区处于部分修改状态，checkpoint restore 是最终兜底。
#[derive(Debug, Clone)]
pub struct ApplyError {
    pub message: String,
    pub rolled_back: Vec<String>,
    pub rollback_failed: Vec<(String, String)>,
}

impl std::fmt::Display for ApplyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)?;
        if !self.rolled_back.is_empty() {
            write!(f, "; rolled back: {}", self.rolled_back.join(", "))?;
        }
        if !self.rollback_failed.is_empty() {
            write!(f, "; ROLLBACK FAILED for:")?;
            for (p, why) in &self.rollback_failed {
                write!(f, " {p} ({why})")?;
            }
        }
        Ok(())
    }
}

impl std::error::Error for ApplyError {}

fn kind_verb(kind: FileChangeKind) -> &'static str {
    match kind {
        FileChangeKind::Created => "created",
        FileChangeKind::Modified => "modified",
        FileChangeKind::Deleted => "deleted",
        FileChangeKind::Renamed => "renamed",
    }
}

fn kind_action(kind: FileChangeKind) -> &'static str {
    match kind {
        FileChangeKind::Created => "create",
        FileChangeKind::Modified => "write",
        FileChangeKind::Deleted => "delete",
        FileChangeKind::Renamed => "rename",
    }
}

impl PatchSet {
    /// 在内存中校验并计算每个文件的目标内容；不触碰磁盘内容（只读）。
    pub fn plan(&self, workspace: &Path) -> Result<Planned, PlanError> {
        let mut errors = Vec::new();
        let mut files = Vec::new();
        let mut seen: HashSet<PathBuf> = HashSet::new();

        if self.ops.is_empty() {
            errors.push(OpError {
                index: 0,
                path: String::new(),
                message: "ops must not be empty".into(),
                path_escape: false,
            });
        }

        for (index, op) in self.ops.iter().enumerate() {
            // 局部宏而非闭包：多个分支都要往 `errors` 里推，闭包会长期持有可变借用。
            macro_rules! fail {
                ($path:expr, err = $e:expr) => {{
                    let e: AgentError = $e;
                    errors.push(OpError {
                        index,
                        path: $path.to_string(),
                        path_escape: matches!(e, AgentError::PathEscape(_)),
                        message: e.to_string(),
                    });
                }};
                ($path:expr, $message:expr $(,)?) => {
                    errors.push(OpError {
                        index,
                        path: $path.to_string(),
                        message: $message,
                        path_escape: false,
                    })
                };
            }
            match op {
                FileOp::Replace { path, hunks } => {
                    let abs = match resolve_write_path(workspace, path) {
                        Ok(p) => p,
                        Err(e) => {
                            fail!(path, err = e);
                            continue;
                        }
                    };
                    if !seen.insert(abs.clone()) {
                        fail!(path, "path appears more than once in this patch".into());
                        continue;
                    }
                    if !abs.is_file() {
                        fail!(path, "does not exist; use op=create to create it".into(),);
                        continue;
                    }
                    let before = match std::fs::read(&abs) {
                        Ok(b) => b,
                        Err(e) => {
                            fail!(path, format!("cannot read: {e}"));
                            continue;
                        }
                    };
                    let original = match String::from_utf8(before.clone()) {
                        Ok(s) => s,
                        Err(_) => {
                            fail!(
                                path,
                                "file is not valid UTF-8; use op=create with overwrite=true to replace it wholesale".into(),
                            );
                            continue;
                        }
                    };
                    match apply_hunks(&original, hunks) {
                        Ok((content, notes)) => files.push(PlannedFile {
                            op_index: index,
                            kind: FileChangeKind::Modified,
                            rel_path: relative_to_workspace(workspace, &abs),
                            abs_path: abs,
                            previous_rel: None,
                            previous_abs: None,
                            before: Some(before),
                            after: Some(content.into_bytes()),
                            notes,
                        }),
                        Err(msg) => fail!(path, msg),
                    }
                }
                FileOp::Create {
                    path,
                    content,
                    overwrite,
                } => {
                    let abs = match resolve_write_path(workspace, path) {
                        Ok(p) => p,
                        Err(e) => {
                            fail!(path, err = e);
                            continue;
                        }
                    };
                    if !seen.insert(abs.clone()) {
                        fail!(path, "path appears more than once in this patch".into());
                        continue;
                    }
                    if abs.is_dir() {
                        fail!(path, "is a directory".into());
                        continue;
                    }
                    let before = match read_optional(&abs) {
                        Ok(b) => b,
                        Err(e) => {
                            fail!(path, format!("cannot read existing file: {e}"));
                            continue;
                        }
                    };
                    if before.is_some() && !overwrite {
                        fail!(
                            path,
                            "already exists; set overwrite=true to replace it or use op=replace to edit it".into(),
                        );
                        continue;
                    }
                    let kind = if before.is_some() {
                        FileChangeKind::Modified
                    } else {
                        FileChangeKind::Created
                    };
                    files.push(PlannedFile {
                        op_index: index,
                        kind,
                        rel_path: relative_to_workspace(workspace, &abs),
                        abs_path: abs,
                        previous_rel: None,
                        previous_abs: None,
                        before,
                        after: Some(content.clone().into_bytes()),
                        notes: Vec::new(),
                    });
                }
                FileOp::Delete { path } => {
                    let abs = match resolve_write_path(workspace, path) {
                        Ok(p) => p,
                        Err(e) => {
                            fail!(path, err = e);
                            continue;
                        }
                    };
                    if !seen.insert(abs.clone()) {
                        fail!(path, "path appears more than once in this patch".into());
                        continue;
                    }
                    if abs.is_dir() {
                        fail!(path, "is a directory; only files can be deleted".into());
                        continue;
                    }
                    match read_optional(&abs) {
                        Ok(Some(before)) => files.push(PlannedFile {
                            op_index: index,
                            kind: FileChangeKind::Deleted,
                            rel_path: relative_to_workspace(workspace, &abs),
                            abs_path: abs,
                            previous_rel: None,
                            previous_abs: None,
                            before: Some(before),
                            after: None,
                            notes: Vec::new(),
                        }),
                        Ok(None) => fail!(path, "does not exist".into()),
                        Err(e) => fail!(path, format!("cannot read: {e}")),
                    }
                }
                FileOp::Rename { from, to } => {
                    let from_abs = match resolve_write_path(workspace, from) {
                        Ok(p) => p,
                        Err(e) => {
                            fail!(from, err = e);
                            continue;
                        }
                    };
                    let to_abs = match resolve_write_path(workspace, to) {
                        Ok(p) => p,
                        Err(e) => {
                            fail!(to, err = e);
                            continue;
                        }
                    };
                    if from_abs == to_abs {
                        fail!(to, "rename source and target are the same path".into());
                        continue;
                    }
                    if !seen.insert(from_abs.clone()) {
                        fail!(from, "path appears more than once in this patch".into());
                        continue;
                    }
                    if !seen.insert(to_abs.clone()) {
                        fail!(to, "path appears more than once in this patch".into());
                        continue;
                    }
                    if from_abs.is_dir() {
                        fail!(from, "is a directory; only files can be renamed".into());
                        continue;
                    }
                    if to_abs.exists() {
                        fail!(to, "target already exists".into());
                        continue;
                    }
                    match read_optional(&from_abs) {
                        Ok(Some(before)) => files.push(PlannedFile {
                            op_index: index,
                            kind: FileChangeKind::Renamed,
                            rel_path: relative_to_workspace(workspace, &to_abs),
                            abs_path: to_abs,
                            previous_rel: Some(relative_to_workspace(workspace, &from_abs)),
                            previous_abs: Some(from_abs),
                            before: Some(before.clone()),
                            after: Some(before),
                            notes: Vec::new(),
                        }),
                        Ok(None) => fail!(from, "does not exist".into()),
                        Err(e) => fail!(from, format!("cannot read: {e}")),
                    }
                }
            }
        }

        if errors.is_empty() {
            Ok(Planned {
                workspace: workspace.to_path_buf(),
                files,
            })
        } else {
            Err(PlanError { errors })
        }
    }

    /// `plan` + `apply` 的便捷组合。
    pub fn plan_and_apply(&self, workspace: &Path) -> Result<Applied, EditError> {
        let planned = self.plan(workspace).map_err(EditError::Plan)?;
        apply(planned).map_err(EditError::Apply)
    }
}

/// `plan_and_apply` 的错误：校验失败（无改动）或写入失败（已回滚 / 部分回滚）。
#[derive(Debug, Clone)]
pub enum EditError {
    Plan(PlanError),
    Apply(ApplyError),
}

impl std::fmt::Display for EditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Plan(e) => write!(f, "{e}"),
            Self::Apply(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for EditError {}

/// 依次应用 hunk；返回新内容与模糊匹配说明。任一 hunk 失败返回给模型的解释。
fn apply_hunks(original: &str, hunks: &[Hunk]) -> Result<(String, Vec<String>), String> {
    if hunks.is_empty() {
        return Err("hunks must not be empty".into());
    }
    let mut content = original.to_string();
    let mut notes = Vec::new();
    for (i, hunk) in hunks.iter().enumerate() {
        if hunk.old.is_empty() {
            return Err(format!("hunk {i}: old text must not be empty"));
        }
        if hunk.replace_all {
            let n = content.matches(&hunk.old).count();
            if n > 0 {
                content = content.replace(&hunk.old, &hunk.new);
                continue;
            }
        }
        match fuzzy::locate(&content, &hunk.old, &hunk.new) {
            Ok(m) => {
                if !m.strategy.is_exact() {
                    notes.push(format!(
                        "hunk {i}: fuzzy matched ({}); re-read the file if the result looks wrong",
                        m.strategy.describe()
                    ));
                }
                content.replace_range(m.start..m.end, &m.replacement);
            }
            Err(e) => {
                // `to_model_message` 在单行摘要之外附上候选位置的行号与原文片段，
                // 模型据此挑一处补上唯一锚点即可消歧，不必拿同一个 `old` 反复重试。
                let msg = e.to_model_message();
                return Err(if matches!(e, fuzzy::MatchError::NotFound { .. }) {
                    format!("hunk {i}: {msg}. Re-read the file and copy the exact text.")
                } else {
                    format!("hunk {i}: {msg}")
                });
            }
        }
    }
    Ok((content, notes))
}

/// 落盘。快照失败时不写任何文件；写入中途失败回滚已写文件。
pub fn apply(planned: Planned) -> Result<Applied, ApplyError> {
    let ctx = current_run();
    let active: Vec<&PlannedFile> = planned.files.iter().filter(|f| !f.is_noop()).collect();

    if let Some(ctx) = &ctx {
        for f in &active {
            let source = f.previous_abs.as_ref().unwrap_or(&f.abs_path);
            if !ctx.attachment_versions.matches(source, f.before.as_deref()) {
                return Err(ApplyError {
                    message: format!(
                        "{} changed since it was attached or read, or its editor selection has no verified disk version. Re-read all pages with read_file and retry the edit against the current contents.",
                        f.previous_rel.as_ref().unwrap_or(&f.rel_path)
                    ),
                    rolled_back: Vec::new(),
                    rollback_failed: Vec::new(),
                });
            }
        }
        if let Err(e) = snapshot_all(ctx, &active) {
            return Err(ApplyError {
                message: format!("checkpoint snapshot failed; nothing was written: {e}"),
                rolled_back: Vec::new(),
                rollback_failed: Vec::new(),
            });
        }
    }

    let mut done: Vec<&PlannedFile> = Vec::new();
    for f in &active {
        if let Err(e) = write_one(f) {
            let (rolled_back, rollback_failed) = rollback(&done);
            return Err(ApplyError {
                message: format!("cannot {} {}: {e}", kind_action(f.kind), f.rel_path),
                rolled_back,
                rollback_failed,
            });
        }
        done.push(f);
    }

    let files: Vec<AppliedFile> = done
        .iter()
        .map(|f| {
            let (added_lines, removed_lines) = f.line_counts();
            AppliedFile {
                change: FileChange {
                    path: f.rel_path.clone(),
                    kind: f.kind,
                    added_lines,
                    removed_lines,
                    previous_path: f.previous_rel.clone(),
                },
                notes: f.notes.clone(),
            }
        })
        .collect();
    if let Some(ctx) = &ctx {
        // Only advance after the entire batch succeeded. A rolled-back write
        // must never authorize a later overwrite using an intermediate version.
        for f in &done {
            if let Some(from) = &f.previous_abs {
                ctx.attachment_versions.refresh(from, None);
            }
            ctx.attachment_versions
                .refresh(&f.abs_path, f.after.as_deref());
        }
        if !ctx.record_changes(files.iter().map(|f| f.change.clone())) {
            warn!(run_id = %ctx.run_id, "change sink poisoned; FilesChanged event will be incomplete");
        }
    }
    Ok(Applied {
        files,
        unchanged: planned
            .files
            .iter()
            .filter(|f| f.is_noop())
            .map(|f| f.rel_path.clone())
            .collect(),
        checkpoint_id: ctx.map(|c| c.checkpoint_id),
    })
}

fn snapshot_all(ctx: &RunContext, files: &[&PlannedFile]) -> Result<(), AgentError> {
    for f in files {
        match f.kind {
            FileChangeKind::Renamed => {
                let from = f
                    .previous_rel
                    .as_deref()
                    .ok_or_else(|| AgentError::Tool("rename without previous path".into()))?;
                ctx.store
                    .snapshot(&ctx.checkpoint_id, from, f.before.as_deref())?;
                ctx.store.snapshot(&ctx.checkpoint_id, &f.rel_path, None)?;
            }
            _ => ctx
                .store
                .snapshot(&ctx.checkpoint_id, &f.rel_path, f.before.as_deref())?,
        }
    }
    Ok(())
}

// Compare against the bytes used for planning, not a fresh baseline taken at
// apply time. This detects intervening edits, but is not an OS-level CAS.
fn check_version(path: &Path, expected: Option<&[u8]>) -> std::io::Result<()> {
    if read_optional(path)?.as_deref() != expected {
        return Err(std::io::Error::other(
            "file changed since planning; re-read the file before retrying",
        ));
    }
    Ok(())
}

fn write_one(f: &PlannedFile) -> std::io::Result<()> {
    match f.kind {
        FileChangeKind::Created | FileChangeKind::Modified => {
            if let Some(parent) = f.abs_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let bytes = f.after.as_deref().unwrap_or_default();
            if f.kind == FileChangeKind::Created {
                check_version(&f.abs_path, None)?;
                atomic_create(&f.abs_path, bytes)
            } else {
                atomic_write_checked(&f.abs_path, bytes, || {
                    check_version(&f.abs_path, f.before.as_deref())
                })
            }
        }
        FileChangeKind::Deleted => {
            check_version(&f.abs_path, f.before.as_deref())?;
            std::fs::remove_file(&f.abs_path)
        }
        FileChangeKind::Renamed => {
            if let Some(parent) = f.abs_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let from = f.previous_abs.as_ref().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "rename without source")
            })?;
            check_version(from, f.before.as_deref())?;
            check_version(&f.abs_path, None)?;
            rename_to_vacant(from, &f.abs_path)
        }
    }
}

/// 逆序恢复已写文件；返回 `(成功列表, 失败列表)`。
fn rollback(done: &[&PlannedFile]) -> (Vec<String>, Vec<(String, String)>) {
    let mut ok = Vec::new();
    let mut failed = Vec::new();
    for f in done.iter().rev() {
        let unchanged = || check_version(&f.abs_path, f.after.as_deref());
        let r = match f.kind {
            FileChangeKind::Created => unchanged().and_then(|_| std::fs::remove_file(&f.abs_path)),
            FileChangeKind::Deleted => {
                atomic_create(&f.abs_path, f.before.as_deref().unwrap_or_default())
            }
            FileChangeKind::Modified => atomic_write_checked(
                &f.abs_path,
                f.before.as_deref().unwrap_or_default(),
                unchanged,
            ),
            FileChangeKind::Renamed => match &f.previous_abs {
                Some(from) => unchanged()
                    .and_then(|_| check_version(from, None))
                    .and_then(|_| rename_to_vacant(&f.abs_path, from)),
                None => Ok(()),
            },
        };
        match r {
            Ok(()) => ok.push(f.rel_path.clone()),
            Err(e) => {
                warn!(path = %f.rel_path, error = %e, "rollback failed");
                failed.push((f.rel_path.clone(), e.to_string()));
            }
        }
    }
    (ok, failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::validate_workspace_root;

    fn ws(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        for (name, content) in files {
            let p = tmp.path().join(name);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, content).unwrap();
        }
        let root =
            validate_workspace_root(&tmp.path().canonicalize().unwrap().to_string_lossy()).unwrap();
        (tmp, root)
    }

    fn read(ws: &Path, rel: &str) -> String {
        std::fs::read_to_string(ws.join(rel)).unwrap()
    }

    fn replace(path: &str, old: &str, new: &str) -> FileOp {
        FileOp::Replace {
            path: path.into(),
            hunks: vec![Hunk {
                old: old.into(),
                new: new.into(),
                replace_all: false,
            }],
        }
    }

    #[test]
    fn intervening_edit_is_preserved_and_earlier_changes_roll_back() {
        let (_t, ws) = ws(&[("a", "one"), ("b", "two")]);
        let plan = PatchSet {
            ops: vec![replace("a", "one", "1"), replace("b", "two", "2")],
        }
        .plan(&ws)
        .unwrap();
        std::fs::write(ws.join("b"), "new").unwrap();
        let err = apply(plan).unwrap_err();
        assert!(err.message.contains("changed since planning"));
        assert_eq!(read(&ws, "a"), "one");
        assert_eq!(read(&ws, "b"), "new");
    }

    #[test]
    fn rollback_does_not_overwrite_an_external_edit() {
        let (_t, ws) = ws(&[("a", "one")]);
        let plan = PatchSet {
            ops: vec![replace("a", "one", "1")],
        }
        .plan(&ws)
        .unwrap();
        std::fs::write(ws.join("a"), "external").unwrap();
        let (restored, failed) = rollback(&[&plan.files[0]]);
        assert!(restored.is_empty());
        assert_eq!(failed.len(), 1);
        assert_eq!(read(&ws, "a"), "external");
    }

    #[test]
    fn plan_reports_every_failing_op_and_writes_nothing() {
        let (_t, ws) = ws(&[
            ("a.txt", "hello\n"),
            ("exists.txt", ""),
            ("target.txt", ""),
            ("dir/keep", ""),
        ]);
        let ps = PatchSet {
            ops: vec![
                replace("a.txt", "nope", "x"),
                FileOp::Create {
                    path: "exists.txt".into(),
                    content: "y".into(),
                    overwrite: false,
                },
                FileOp::Delete {
                    path: "missing".into(),
                },
                FileOp::Rename {
                    from: "dir/keep".into(),
                    to: "target.txt".into(),
                },
                FileOp::Delete {
                    path: "../escape".into(),
                },
            ],
        };
        let err = ps.plan(&ws).unwrap_err();
        let idx: Vec<usize> = err.errors.iter().map(|e| e.index).collect();
        assert_eq!(idx, vec![0, 1, 2, 3, 4], "{err}");
        assert!(err.errors[0].message.contains("not found"));
        assert!(err.errors[1].message.contains("already exists"));
        assert!(err.errors[3].message.contains("target already exists"));
        assert!(
            err.errors[4].message.contains("escape"),
            "{}",
            err.errors[4].message
        );
        assert!(err.errors[4].path_escape);
        assert!(!err.errors[0].path_escape);
        assert_eq!(err.path_escape().map(|e| e.index), Some(4));
        assert_eq!(read(&ws, "a.txt"), "hello\n");
    }

    #[test]
    fn duplicate_paths_are_rejected() {
        let (_t, ws) = ws(&[("a.txt", "x\n")]);
        let ps = PatchSet {
            ops: vec![replace("a.txt", "x", "y"), replace("./a.txt", "x", "z")],
        };
        let err = ps.plan(&ws).unwrap_err();
        assert_eq!(err.errors.len(), 1);
        assert!(err.errors[0].message.contains("more than once"));
    }

    #[test]
    fn apply_all_op_kinds_and_reports_changes() {
        let (_t, ws) = ws(&[
            ("a.txt", "one\ntwo\n"),
            ("gone.txt", "bye\n"),
            ("old.rs", "fn x() {}\n"),
        ]);
        let ps = PatchSet {
            ops: vec![
                replace("a.txt", "two", "TWO"),
                FileOp::Create {
                    path: "new/deep/file.txt".into(),
                    content: "a\nb\n".into(),
                    overwrite: false,
                },
                FileOp::Delete {
                    path: "gone.txt".into(),
                },
                FileOp::Rename {
                    from: "old.rs".into(),
                    to: "src/new.rs".into(),
                },
            ],
        };
        let applied = ps.plan_and_apply(&ws).unwrap();
        assert_eq!(read(&ws, "a.txt"), "one\nTWO\n");
        assert_eq!(read(&ws, "new/deep/file.txt"), "a\nb\n");
        assert!(!ws.join("gone.txt").exists());
        assert!(!ws.join("old.rs").exists());
        assert_eq!(read(&ws, "src/new.rs"), "fn x() {}\n");

        let kinds: Vec<_> = applied.files.iter().map(|f| f.change.kind).collect();
        assert_eq!(
            kinds,
            vec![
                FileChangeKind::Modified,
                FileChangeKind::Created,
                FileChangeKind::Deleted,
                FileChangeKind::Renamed
            ]
        );
        assert_eq!(
            (
                applied.files[0].change.added_lines,
                applied.files[0].change.removed_lines
            ),
            (1, 1)
        );
        assert_eq!(applied.files[1].change.added_lines, 2);
        assert_eq!(applied.files[2].change.removed_lines, 1);
        assert_eq!(
            applied.files[3].change.previous_path.as_deref(),
            Some("old.rs")
        );
        assert!(applied.checkpoint_id.is_none());
        let s = applied.summary();
        assert!(s.contains("modified a.txt (+1 -1)"), "{s}");
        assert!(s.contains("renamed old.rs -> src/new.rs"), "{s}");
    }

    #[test]
    fn fuzzy_hunk_adds_note_and_diff_preview_matches_apply() {
        let (_t, ws) = ws(&[("a.rs", "fn a() {\n    1   \n}\n")]);
        let ps = PatchSet {
            ops: vec![replace("a.rs", "fn a() {\n    1\n}", "fn a() {\n    2\n}")],
        };
        let planned = ps.plan(&ws).unwrap();
        assert_eq!(planned.files[0].notes.len(), 1);
        assert!(planned.files[0].notes[0].contains("trailing whitespace"));
        let preview = planned.unified_diff();
        assert!(preview.contains("--- a/a.rs\n+++ b/a.rs\n"), "{preview}");
        assert!(
            preview.contains("# note: hunk 0: fuzzy matched"),
            "{preview}"
        );
        let applied = apply(planned).unwrap();
        assert_eq!(read(&ws, "a.rs"), "fn a() {\n    2\n}\n");
        assert!(applied.files[0].notes[0].contains("fuzzy matched"));
    }

    #[test]
    fn identical_replacement_is_a_noop() {
        let (_t, ws) = ws(&[("a.txt", "same\n")]);
        let ps = PatchSet {
            ops: vec![replace("a.txt", "same", "same")],
        };
        let applied = ps.plan_and_apply(&ws).unwrap();
        assert!(applied.files.is_empty());
        assert_eq!(applied.unchanged, vec!["a.txt".to_string()]);
    }

    #[test]
    fn replace_all_replaces_exact_occurrences() {
        let (_t, ws) = ws(&[("a.txt", "x = 1\nx = 1\n")]);
        let ps = PatchSet {
            ops: vec![FileOp::Replace {
                path: "a.txt".into(),
                hunks: vec![Hunk {
                    old: "x = 1".into(),
                    new: "x = 2".into(),
                    replace_all: true,
                }],
            }],
        };
        ps.plan_and_apply(&ws).unwrap();
        assert_eq!(read(&ws, "a.txt"), "x = 2\nx = 2\n");
    }

    #[test]
    fn preview_covers_delete_and_rename() {
        let (_t, ws) = ws(&[("gone.txt", "bye\n"), ("a.txt", "x\n")]);
        let ps = PatchSet {
            ops: vec![
                FileOp::Delete {
                    path: "gone.txt".into(),
                },
                FileOp::Rename {
                    from: "a.txt".into(),
                    to: "b.txt".into(),
                },
            ],
        };
        let d = ps.plan(&ws).unwrap().unified_diff();
        assert!(d.contains("--- a/gone.txt\n+++ /dev/null\n"), "{d}");
        assert!(d.contains("rename a.txt -> b.txt"), "{d}");
    }

    #[cfg(unix)]
    #[test]
    fn mid_apply_failure_rolls_back_earlier_files() {
        use std::os::unix::fs::PermissionsExt;
        let (_t, ws) = ws(&[("a.txt", "orig\n"), ("locked/b.txt", "b\n")]);
        // 只读目录：无法在其中创建临时文件 → 第二个 op 的写入失败。root 下 chmod 不生效，跳过。
        let locked = ws.join("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
        if std::fs::write(locked.join("probe"), "x").is_ok() {
            let _ = std::fs::remove_file(locked.join("probe"));
            eprintln!("running as root; skipping permission-based rollback test");
            return;
        }
        let ps = PatchSet {
            ops: vec![
                replace("a.txt", "orig", "changed"),
                replace("locked/b.txt", "b", "B"),
            ],
        };
        let err = match ps.plan_and_apply(&ws) {
            Err(EditError::Apply(e)) => e,
            other => panic!("expected apply error, got {other:?}"),
        };
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(err.message.contains("locked/b.txt"), "{err}");
        assert_eq!(err.rolled_back, vec!["a.txt".to_string()]);
        assert!(err.rollback_failed.is_empty());
        assert_eq!(read(&ws, "a.txt"), "orig\n");
        assert_eq!(read(&ws, "locked/b.txt"), "b\n");
    }

    #[test]
    fn json_shape_of_ops() {
        let ps: PatchSet = serde_json::from_str(
            r#"{"ops":[
                {"op":"replace","path":"a","hunks":[{"old":"x","new":"y"}]},
                {"op":"create","path":"b","content":"c"},
                {"op":"delete","path":"d"},
                {"op":"rename","from":"e","to":"f"}
            ]}"#,
        )
        .unwrap();
        assert_eq!(ps.ops.len(), 4);
        assert!(matches!(
            &ps.ops[1],
            FileOp::Create {
                overwrite: false,
                ..
            }
        ));
    }
}
