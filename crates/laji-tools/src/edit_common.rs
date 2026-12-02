//! 写类工具共用的 PatchSet 执行与预览封装。
//!
//! 所有写类 builtin（`apply_patch` / `write_file` / `edit_files` / `delete_file` / `rename_file`）
//! 都构造一个 `PatchSet` 交给 `laji-edit`，从而统一获得：模糊匹配回退、
//! 原子写 + 失败回滚、当前 Run 的 checkpoint 快照与 `FileChange` 上报。

use std::path::Path;

use laji_core::stream_limits::truncate_middle;
use laji_core::{AgentError, AgentResult, ToolInvocationResult};
use laji_edit::{Applied, EditError, FileOp, PatchSet};

use crate::{err_output, ok_output};

/// 审批预览 unified diff 上限（字节）；超出保头尾截断。
const MAX_PREVIEW_BYTES: usize = 64 * 1024;

/// 验证产物的正确去处（提示词侧见 laji-system-prompt 的 File I/O 段）。
const SCRATCH_HINT: &str = ".laji/scratch/<yyyymmdd>-<topic>-<n>.<ext>";

/// 单次写类工具调用的**新增内容**体量上限（字节）。
///
/// 单回合输出受 `max_tokens` 约束（`laji-model` 兜底 8192）。更大的 `content` / hunks 会在
/// JSON 字符串中间被厂商硬截断，表现为随机的 `invalid arguments: EOF while parsing a string`；
/// 若那段超长输出里没有可上报的正文，整个回合还会以「空回答」重试同一段内容而空转。
/// 12 KiB ≈ 150 行 / 3000 token：一次调用装得下，且远低于兜底预算。
///
/// 对应提示词硬约束见 laji-system-prompt 的 File I/O 段。
pub(crate) const MAX_CALL_CONTENT_BYTES: usize = 12 * 1024;

/// `ps` 里所有 op 会**新增**的字节总量：`Replace` 数 hunks 的 `new`，`Create` 数 `content`。
/// 只看新增侧——`old` 是模型必须复述的原文，压不住，也不该拿它当闸门。
fn new_content_bytes(ps: &PatchSet) -> usize {
    ps.ops
        .iter()
        .map(|op| match op {
            FileOp::Replace { hunks, .. } => hunks.iter().map(|h| h.new.len()).sum(),
            FileOp::Create { content, .. } => content.len(),
            FileOp::Delete { .. } | FileOp::Rename { .. } => 0,
        })
        .sum()
}

/// 内容超限时回灌模型的解释（`invoke` 与 `preview` 共用）；`what` 说明是哪部分超了。
pub(crate) fn oversize_message(what: &str, bytes: usize) -> String {
    format!(
        "{what} is {bytes} bytes (~{} tokens), above the {MAX_CALL_CONTENT_BYTES}-byte \
         single-call limit. A tool call that large gets cut off mid-JSON when it hits the output \
         token limit, and nothing is written. Build the file in steps: first call builtin:write_file \
         with a small skeleton (or the first section), then append the remaining sections with \
         builtin:apply_patch hunks (or builtin:edit_files). Keep each call's content well under \
         {MAX_CALL_CONTENT_BYTES} bytes.",
        bytes / 4
    )
}

/// 整个 PatchSet 是否超出单次限额；超了给出回灌文本。
fn oversize_rejection(ps: &PatchSet) -> Option<String> {
    let bytes = new_content_bytes(ps);
    if bytes <= MAX_CALL_CONTENT_BYTES {
        return None;
    }
    let biggest = ps
        .ops
        .iter()
        .max_by_key(|op| match op {
            FileOp::Replace { hunks, .. } => hunks.iter().map(|h| h.new.len()).sum::<usize>(),
            FileOp::Create { content, .. } => content.len(),
            FileOp::Delete { .. } | FileOp::Rename { .. } => 0,
        })
        .map(FileOp::primary_path)
        .unwrap_or_default();
    let what = format!(
        "this call's new content ({} op(s), largest `{biggest}`)",
        ps.ops.len()
    );
    Some(oversize_message(&what, bytes))
}

/// 根目录新文件是否为验证产物（探针脚本 / 日志 / 临时转储）。
///
/// 只拦**新建**（`FileOp::Create`）且只看**深度 1** 的文件名模式：既有文件的编辑、
/// 带子目录的路径（含 `.laji/scratch/…` 本身）一律放行，避免误伤正常项目文件。
fn is_root_probe_artifact(rel_path: &str) -> bool {
    let normalized = rel_path.replace('\\', "/");
    let mut comps = normalized.split('/');
    let first = comps.next().unwrap_or("");
    if first.is_empty() || comps.next().is_some() {
        return false;
    }
    let name = first.to_ascii_lowercase();
    name.contains("probe")
        || name.contains("scratch")
        || name.ends_with(".log")
        || name.ends_with(".pdb")
        || name.starts_with("debug-")
        || name.starts_with("debug_")
        || name.starts_with("check-")
        || name.starts_with("check_")
        || name.starts_with("tmp-")
        || name.starts_with("tmp_")
        || name.starts_with("temp-")
        || name.starts_with("temp_")
}

/// PatchSet 中第一个命中硬闸的根目录验证产物路径。
fn root_probe_artifact(ps: &PatchSet) -> Option<&str> {
    ps.ops.iter().find_map(|op| match op {
        FileOp::Create { path, .. } if is_root_probe_artifact(path) => Some(path.as_str()),
        _ => None,
    })
}

/// 执行 PatchSet；`render` 把成功结果格式化成回灌模型的文本。
///
/// 校验 / 写入失败的解释文本以 `ok=false` 返回；唯一例外是路径越界：
/// 与其它工具一致地抛 `AgentError::PathEscape`，让审计与策略层能区分「参数错」与「越界尝试」。
pub(crate) fn run_patchset(
    ps: &PatchSet,
    workspace: &Path,
    render: impl FnOnce(&Applied) -> String,
) -> AgentResult<ToolInvocationResult> {
    if let Some(path) = root_probe_artifact(ps) {
        return Ok(err_output(format!(
            "rejected: `{path}` looks like a verification artifact (probe/log/temp). \
             The workspace root is for the user's own files — write these to `{SCRATCH_HINT}` instead. \
             If it really is a project file, give it a meaningful name or ask the user."
        )));
    }
    if let Some(reason) = oversize_rejection(ps) {
        return Ok(err_output(format!("rejected: {reason}")));
    }
    match ps.plan_and_apply(workspace) {
        Ok(applied) => {
            let mut out = render(&applied);
            for f in &applied.files {
                for n in &f.notes {
                    out.push_str(&format!("\nnote: {n}"));
                }
            }
            Ok(ok_output(out))
        }
        Err(EditError::Plan(e)) => match e.path_escape() {
            Some(op) => Err(AgentError::PathEscape(op.message.clone())),
            None => Ok(err_output(e.to_string().trim_end().to_string())),
        },
        Err(EditError::Apply(e)) => Ok(err_output(format!("write failed: {e}"))),
    }
}

/// 审批预览：与 `run_patchset` 走同一套 `plan`，保证「看到的就是写入的」。
/// 校验失败时直接给出原因，省一轮往返。
pub(crate) fn preview_patchset(ps: &PatchSet, workspace: &Path) -> Option<String> {
    if let Some(path) = root_probe_artifact(ps) {
        return Some(format!(
            "(patch will fail) `{path}` looks like a verification artifact — write it to `{SCRATCH_HINT}` instead."
        ));
    }
    if let Some(reason) = oversize_rejection(ps) {
        return Some(format!("(will fail) {reason}"));
    }
    match ps.plan(workspace) {
        Ok(planned) if !planned.has_changes() => Some("(no changes)".into()),
        Ok(planned) => Some(truncate_middle(&planned.unified_diff(), MAX_PREVIEW_BYTES)),
        Err(e) => Some(format!("(patch will fail) {}", e.to_string().trim_end())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_probe_patterns() {
        assert!(is_root_probe_artifact("_probe_spawn.pdb"));
        assert!(is_root_probe_artifact("cargo-build.log"));
        assert!(is_root_probe_artifact("debug-routes.sh"));
        assert!(is_root_probe_artifact("check-dns.sh"));
        assert!(is_root_probe_artifact("tmp-output.json"));
        assert!(is_root_probe_artifact("my-scratch.txt"));
        assert!(is_root_probe_artifact(r"Debug_Run.log"));

        assert!(!is_root_probe_artifact("README.md"));
        assert!(!is_root_probe_artifact("src/main.rs"));
        assert!(!is_root_probe_artifact(
            ".laji/scratch/20261003-probe-1.pdb"
        ));
        assert!(!is_root_probe_artifact(".laji/memory.md"));
        assert!(!is_root_probe_artifact(""));
    }

    #[test]
    fn edit_of_existing_root_file_is_not_blocked() {
        assert!(!is_root_probe_artifact("debug.md")); // 既有文件名不拦，交给编辑守卫
    }

    #[test]
    fn run_patchset_rejects_root_probe_create() {
        let tmp = tempfile::tempdir().unwrap();
        let ps = PatchSet {
            ops: vec![FileOp::Create {
                path: "probe-x.log".into(),
                content: "x".into(),
                overwrite: true,
            }],
        };
        let res = run_patchset(&ps, tmp.path(), |_| "ok".into()).unwrap();
        assert!(!res.ok);
        assert!(res.output.contains(".laji/scratch"));
    }

    #[test]
    fn run_patchset_allows_scratch_dir_and_normal_files() {
        let tmp = tempfile::tempdir().unwrap();
        for path in [".laji/scratch/20261003-probe-1.log", "notes.txt"] {
            let ps = PatchSet {
                ops: vec![FileOp::Create {
                    path: path.into(),
                    content: "x".into(),
                    overwrite: true,
                }],
            };
            let res = run_patchset(&ps, tmp.path(), |_| "ok".into()).unwrap();
            assert!(res.ok, "{path} should pass");
        }
    }
}
