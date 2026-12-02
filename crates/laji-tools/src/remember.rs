//! `builtin:remember` / `forget_memory` / `correct_memory`：Memory V2 工具。

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use laji_core::memory::{append_note, project_memory_path, today_utc, AppendOutcome};
use laji_core::{
    current_run, AgentError, AgentResult, MemorySource, MemoryStore, MemoryWriteOutcome,
    MemoryWriteRequest, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

/// 记忆写入侧事件：经 `RunContext.side_events` → `MemoryWritten` RunEvent，
/// 活动流出「Memory · 写入记忆 / 删除记忆 / 编辑记忆」步骤条行。
pub(crate) fn emit_memory_side_event(
    action: &str,
    outcome: &str,
    note: &str,
    entry_id: Option<String>,
    reason: Option<String>,
) {
    if let Some(ctx) = current_run() {
        if let Some(side) = ctx.side_events.as_ref() {
            let _ = side.send(laji_core::RunSideEvent::MemoryWritten {
                action: action.to_string(),
                outcome: outcome.to_string(),
                note: note.chars().take(200).collect(),
                entry_id,
                reason,
            });
        }
    }
}

pub struct RememberTool;

#[derive(Deserialize)]
struct RememberArgs {
    note: String,
    #[serde(default)]
    confirm: bool,
}

#[async_trait]
impl Tool for RememberTool {
    fn name(&self) -> &str {
        "builtin:remember"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Save one durable fact to project memory (verified source). One short line per call; duplicates ignored. If the result says the fact was deferred (too similar to an existing entry), do NOT retry: use builtin:correct_memory on the closest entry instead.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "Single-line fact" },
                    "confirm": { "type": "boolean", "description": "Required true when storing inferred facts; it cannot force past a similar-entry defer" }
                },
                "required": ["note"]
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: RememberArgs = parse_args(arguments_json)?;
        if let Some(ctx) = current_run() {
            if let Some(memory) = ctx.memory.clone() {
                return invoke_memory_v2(memory, workspace, &args).await;
            }
        }
        invoke_legacy(workspace, &args.note).await
    }

    async fn preview(&self, arguments_json: &str, _workspace: &Path) -> Option<String> {
        let args: RememberArgs = parse_args(arguments_json).ok()?;
        Some(format!("+ - [{}] {}", today_utc(), args.note.trim()))
    }
}

async fn invoke_memory_v2(
    memory: Arc<dyn MemoryStore>,
    workspace: &Path,
    args: &RememberArgs,
) -> AgentResult<ToolInvocationResult> {
    let ws_id = workspace_id(workspace);
    let req = MemoryWriteRequest {
        workspace_id: ws_id.clone(),
        content: args.note.clone(),
        source: MemorySource::UserConfirmed,
        confidence: None,
        tool_name: Some("builtin:remember".into()),
        tool_call_id: current_run().and_then(|c| c.current_tool_call_id()),
        user_confirmed_inferred: args.confirm,
    };
    match memory.write(&req)? {
        MemoryWriteOutcome::Appended { id } => {
            let path = project_memory_path(workspace);
            let _ = memory.export_markdown(&workspace_id(workspace), &path);
            emit_memory_side_event("write", "appended", &args.note, Some(id.clone()), None);
            Ok(ok_output(format!("remembered (id={id})")))
        }
        MemoryWriteOutcome::Duplicate { existing_id } => {
            emit_memory_side_event(
                "write",
                "duplicate",
                &args.note,
                Some(existing_id.clone()),
                None,
            );
            Ok(ok_output(format!("already remembered (id={existing_id})")))
        }
        MemoryWriteOutcome::Rejected { reason } => {
            emit_memory_side_event("write", "rejected", &args.note, None, Some(reason.clone()));
            Ok(err_output(reason))
        }
        MemoryWriteOutcome::Conflict {
            existing_id,
            reason,
        } => {
            emit_memory_side_event(
                "write",
                "conflict",
                &args.note,
                Some(existing_id.clone()),
                Some(reason.clone()),
            );
            Ok(err_output(format!("conflict {existing_id}: {reason}")))
        }
        MemoryWriteOutcome::Deferred { reason } => {
            // 挂起既不是成功也不是拒绝：这条没进记忆，但也没被否。实测反复 remember、带不带
            // `confirm` 都不会改变结果，唯一有效路径是 supersede 掉最相近的那条。
            // 因此这里必须把「下一步」直接交给模型，否在它只能在黑箱里猜（现场：去撞 rules 文件）。
            emit_memory_side_event("write", "deferred", &args.note, None, Some(reason.clone()));
            let hint = supersede_hint(memory.as_ref(), &ws_id, &args.note);
            Ok(ok_output(format!(
                "NOT saved yet — {reason}\n\
                 这条与已有记忆相似/冲突，已登记待裁决：重发 remember 或带 confirm 都不会改变结果。\n\
                 要立刻生效，改用 builtin:correct_memory 覆盖最相近的一条（也告诉用户它尚未生效）：\n{hint}"
            )))
        }
    }
}

/// 挂起后交给模型的下一步：同工作区最相近的活跃条目（`correct_memory` 按 id 或原文定位）。
fn supersede_hint(memory: &dyn MemoryStore, ws_id: &str, note: &str) -> String {
    let entries = match memory.recall_for_workspace(ws_id, note, 3, 0.0) {
        Ok(entries) => entries,
        Err(err) => return format!("- (无法列出相近条目：{err})"),
    };
    let lines: Vec<String> = entries
        .iter()
        .filter(|entry| !entry.revoked)
        .map(|entry| {
            let preview: String = entry.content.chars().take(120).collect();
            format!("- id={} 「{preview}」", entry.id)
        })
        .collect();
    if lines.is_empty() {
        "- (没有可列出的相近条目；直接告诉用户这条被挂起、尚未生效)".to_string()
    } else {
        lines.join("\n")
    }
}

async fn invoke_legacy(workspace: &Path, note: &str) -> AgentResult<ToolInvocationResult> {
    let path = project_memory_path(workspace);
    match append_note(&path, note, &today_utc()) {
        Ok(AppendOutcome::Appended { total_bytes }) => {
            emit_memory_side_event("write", "appended", note, None, None);
            Ok(ok_output(format!(
                "remembered ({total_bytes} bytes in .laji/memory.md)"
            )))
        }
        Ok(AppendOutcome::Duplicate) => {
            emit_memory_side_event("write", "duplicate", note, None, None);
            Ok(ok_output("already remembered".to_string()))
        }
        Err(AgentError::Tool(msg)) => Ok(err_output(msg)),
        Err(e) => Ok(err_output(format!("cannot write memory: {e}"))),
    }
}

pub struct ForgetMemoryTool;

#[derive(Deserialize)]
struct ForgetArgs {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

#[async_trait]
impl Tool for ForgetMemoryTool {
    fn name(&self) -> &str {
        "builtin:forget_memory"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Revoke one memory entry by id or exact note text.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Memory entry id from remember output" },
                    "note": { "type": "string", "description": "Exact note text to revoke" }
                }
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: ForgetArgs = parse_args(arguments_json)?;
        let memory = match current_run().and_then(|c| c.memory.clone()) {
            Some(m) => m,
            None => return Ok(err_output("memory store unavailable")),
        };
        let ws_id = workspace_id(workspace);
        let id = match resolve_entry_id(memory.as_ref(), &ws_id, &args)? {
            Some(id) => id,
            None => return Ok(err_output("memory entry not found")),
        };
        if memory.revoke(&id)? {
            let _ = memory.export_markdown(&ws_id, &project_memory_path(workspace));
            let note = memory
                .get(&id)
                .ok()
                .flatten()
                .map(|e| e.content)
                .unwrap_or_else(|| id.clone());
            emit_memory_side_event("forget", "revoked", &note, Some(id.clone()), None);
            Ok(ok_output(format!("forgotten (id={id})")))
        } else {
            Ok(err_output(format!("already revoked or missing: {id}")))
        }
    }

    async fn preview(&self, arguments_json: &str, _workspace: &Path) -> Option<String> {
        let args: ForgetArgs = parse_args(arguments_json).ok()?;
        Some(format!(
            "- revoke {}",
            args.id.or(args.note).unwrap_or_else(|| "?".into())
        ))
    }
}

pub struct CorrectMemoryTool;

#[derive(Deserialize)]
struct CorrectArgs {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    old_note: Option<String>,
    note: String,
    #[serde(default)]
    confirm: bool,
}

#[async_trait]
impl Tool for CorrectMemoryTool {
    fn name(&self) -> &str {
        "builtin:correct_memory"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Replace an existing memory entry with corrected text (supersedes old id). This is also the way out of a deferred `builtin:remember`: point it at the closest existing entry.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Entry id to supersede" },
                    "old_note": { "type": "string", "description": "Exact old note text if id unknown" },
                    "note": { "type": "string", "description": "Corrected single-line fact" },
                    "confirm": { "type": "boolean", "description": "Required true when correcting inferred facts" }
                },
                "required": ["note"]
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: CorrectArgs = parse_args(arguments_json)?;
        let memory = match current_run().and_then(|c| c.memory.clone()) {
            Some(m) => m,
            None => return Ok(err_output("memory store unavailable")),
        };
        let ws_id = workspace_id(workspace);
        let old_id = match resolve_entry_id(
            memory.as_ref(),
            &ws_id,
            &ForgetArgs {
                id: args.id.clone(),
                note: args.old_note.clone(),
            },
        )? {
            Some(id) => id,
            None => return Ok(err_output("memory entry not found")),
        };
        let req = MemoryWriteRequest {
            workspace_id: ws_id.clone(),
            content: args.note.clone(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            tool_name: Some("builtin:correct_memory".into()),
            tool_call_id: current_run().and_then(|c| c.current_tool_call_id()),
            user_confirmed_inferred: args.confirm,
        };
        match memory.supersede(&old_id, &req)? {
            MemoryWriteOutcome::Appended { id } => {
                let _ = memory.export_markdown(&ws_id, &project_memory_path(workspace));
                emit_memory_side_event("correct", "appended", &args.note, Some(id.clone()), None);
                Ok(ok_output(format!(
                    "corrected (supersedes {old_id}, new id={id})"
                )))
            }
            MemoryWriteOutcome::Duplicate { existing_id } => {
                emit_memory_side_event(
                    "correct",
                    "duplicate",
                    &args.note,
                    Some(existing_id.clone()),
                    None,
                );
                Ok(ok_output(format!("already remembered (id={existing_id})")))
            }
            MemoryWriteOutcome::Rejected { reason } => {
                emit_memory_side_event(
                    "correct",
                    "rejected",
                    &args.note,
                    None,
                    Some(reason.clone()),
                );
                Ok(err_output(reason))
            }
            MemoryWriteOutcome::Conflict {
                existing_id,
                reason,
            } => {
                emit_memory_side_event(
                    "correct",
                    "conflict",
                    &args.note,
                    Some(existing_id.clone()),
                    Some(reason.clone()),
                );
                Ok(err_output(format!("conflict {existing_id}: {reason}")))
            }
            MemoryWriteOutcome::Deferred { reason } => {
                // supersede 也可能被挂起（旧条目之外还有别的相似条目）：如实说没落库，
                // 并告诉模型去哪找下一条可覆盖的。
                emit_memory_side_event(
                    "correct",
                    "deferred",
                    &args.note,
                    None,
                    Some(reason.clone()),
                );
                let hint = supersede_hint(memory.as_ref(), &ws_id, &args.note);
                Ok(ok_output(format!(
                    "NOT saved yet — {reason}\n\
                     旧条目已撤销，但新内容又与另一条相似/冲突。换一条更相近的 id 再试：\n{hint}"
                )))
            }
        }
    }

    async fn preview(&self, arguments_json: &str, _workspace: &Path) -> Option<String> {
        let args: CorrectArgs = parse_args(arguments_json).ok()?;
        Some(format!(
            "~ {} → {}",
            args.old_note.or(args.id).unwrap_or_else(|| "?".into()),
            args.note.trim()
        ))
    }
}

fn resolve_entry_id(
    memory: &dyn MemoryStore,
    workspace_id: &str,
    args: &ForgetArgs,
) -> AgentResult<Option<String>> {
    if let Some(id) = args.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(memory.get(id)?.map(|e| e.id));
    }
    if let Some(note) = args
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let entries = memory.list_for_workspace(workspace_id)?;
        let norm = note.to_ascii_lowercase();
        for e in entries {
            if !e.revoked && e.content.trim().eq_ignore_ascii_case(note)
                || e.content.trim().to_ascii_lowercase() == norm
            {
                return Ok(Some(e.id));
            }
        }
    }
    if args.id.is_some() || args.note.is_some() {
        return Ok(None);
    }
    Err(AgentError::Tool("provide id or note".into()))
}

/// store 内的 workspace 键：必须与 Run 管线（`validate_workspace_root` → `workspace_key`）一致，
/// 否则模型 `remember` 写一套、`sync_workspace` 导入另一套，条目会翻倍。
pub(crate) fn workspace_id(workspace: &Path) -> String {
    laji_core::workspace::workspace_key(workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::memory::{read_memory, MEMORY_MAX_BYTES};
    use laji_core::MemoryEntry;

    /// 只实现挂起提示需要的那几个方法；其余用 trait 默认实现。
    struct FakeMemory {
        entries: Vec<MemoryEntry>,
    }

    impl MemoryStore for FakeMemory {
        fn list_active(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(self.entries.clone())
        }

        fn list_for_workspace(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(self.entries.clone())
        }

        fn get(&self, id: &str) -> AgentResult<Option<MemoryEntry>> {
            Ok(self.entries.iter().find(|e| e.id == id).cloned())
        }

        fn write(&self, _req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
            Ok(MemoryWriteOutcome::Rejected {
                reason: "unused in this test".into(),
            })
        }

        fn revoke(&self, _id: &str) -> AgentResult<bool> {
            Ok(false)
        }

        fn supersede(
            &self,
            _old_id: &str,
            _req: &MemoryWriteRequest,
        ) -> AgentResult<MemoryWriteOutcome> {
            Ok(MemoryWriteOutcome::Rejected {
                reason: "unused in this test".into(),
            })
        }

        fn import_markdown_file(&self, _workspace_id: &str, _path: &Path) -> AgentResult<u32> {
            Ok(0)
        }

        fn export_markdown(&self, _workspace_id: &str, _path: &Path) -> AgentResult<()> {
            Ok(())
        }

        fn recall_for_workspace(
            &self,
            _workspace_id: &str,
            _query: &str,
            top_k: usize,
            _min_score: f32,
        ) -> AgentResult<Vec<MemoryEntry>> {
            Ok(self.entries.iter().take(top_k).cloned().collect())
        }
    }

    fn entry(id: &str, content: &str, revoked: bool) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: "/ws".into(),
            content: content.into(),
            source: MemorySource::UserConfirmed,
            confidence: 1.0,
            created_at_ms: 0,
            supersedes: None,
            revoked,
            tool_name: None,
            tool_call_id: None,
        }
    }

    /// 挂起时必须把「同工作区最相近的那条」交给模型：否则它只能反复 remember 或去撞别的文件。
    #[test]
    fn deferred_hint_lists_closest_active_entries() {
        let memory = FakeMemory {
            entries: vec![
                entry("id-rust", "本项目跑 Rust 测试必须走 WSL", false),
                entry("id-dead", "已被撤销的旧条目", true),
            ],
        };
        let hint = supersede_hint(&memory, "/ws", "本项目跑 Java 测试必须走 WSL");
        assert!(hint.contains("id=id-rust"), "{hint}");
        assert!(hint.contains("本项目跑 Rust 测试必须走 WSL"), "{hint}");
        assert!(!hint.contains("id-dead"), "撤销过的条目不应进提示: {hint}");
    }

    #[test]
    fn deferred_hint_without_candidates_says_so() {
        let memory = FakeMemory { entries: vec![] };
        let hint = supersede_hint(&memory, "/ws", "随便一条");
        assert!(hint.contains("没有可列出的相近条目"), "{hint}");
    }

    #[tokio::test]
    async fn remember_appends_dedupes_and_reports_full_file() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        let tool = RememberTool;
        let r = tool
            .invoke(r#"{"note":"cargo test needs WSL","confirm":true}"#, &ws)
            .await
            .unwrap();
        assert!(r.ok, "{}", r.output);
        let r = tool
            .invoke(r#"{"note":" cargo test needs WSL ","confirm":true}"#, &ws)
            .await
            .unwrap();
        assert!(r.ok);
        let text = read_memory(&project_memory_path(&ws)).unwrap().unwrap();
        assert!(!text.is_empty());

        let r = tool
            .invoke(r#"{"note":"a\nb","confirm":true}"#, &ws)
            .await
            .unwrap();
        assert!(!r.ok);
        assert!(r.output.contains("single line") || r.output.contains("single-line"));

        std::fs::write(
            project_memory_path(&ws),
            format!("- [2026-01-01] {}\n", "z".repeat(MEMORY_MAX_BYTES)),
        )
        .unwrap();
        let r = tool
            .invoke(r#"{"note":"one more","confirm":true}"#, &ws)
            .await
            .unwrap();
        assert!(!r.ok);
    }
}
