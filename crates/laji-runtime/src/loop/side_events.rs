//! 工具旁路事件（todo / 子 agent / terminal stream）→ RunEvent。

use laji_core::{AgentResult, RunSideEvent};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{
    MemoryWritten, SubagentFinished, SubagentStarted, TodoItem as ProtoTodoItem, TodosUpdated,
    ToolCallProgress, ToolOutputDelta,
};

use crate::events::RunEventWriter;

use super::deps::RunDeps;

/// 旁路事件 → `RunEvent`（+ todo 持久化）。
pub(crate) async fn handle_side_event(
    run_id: &str,
    ev: RunSideEvent,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<()> {
    match ev {
        RunSideEvent::TodosUpdated(todos) => {
            deps.store.update_run_todos(run_id, &todos)?;
            writer
                .emit(Payload::TodosUpdated(TodosUpdated {
                    todos: todos
                        .iter()
                        .map(|t| ProtoTodoItem {
                            id: t.id.clone(),
                            content: t.content.clone(),
                            status: t.status as i32,
                        })
                        .collect(),
                }))
                .await?;
        }
        RunSideEvent::SubagentStarted {
            child_run_id,
            task,
            kind,
        } => {
            tracing::info!(
                parent = %run_id,
                child = %child_run_id,
                kind = %kind.as_str(),
                "SubagentStarted emitted on parent run"
            );
            writer
                .emit(Payload::SubagentStarted(SubagentStarted {
                    child_run_id,
                    task,
                    kind: kind.as_str().to_string(),
                }))
                .await?;
        }
        RunSideEvent::SubagentFinished {
            child_run_id,
            status,
            summary_len,
        } => {
            writer
                .emit(Payload::SubagentFinished(SubagentFinished {
                    child_run_id,
                    status: status as i32,
                    summary_len,
                }))
                .await?;
        }
        RunSideEvent::ToolOutputDelta {
            call_id,
            text_delta,
        } => {
            writer
                .emit(Payload::ToolOutputDelta(ToolOutputDelta {
                    call_id,
                    text_delta,
                }))
                .await?;
        }
        RunSideEvent::ToolProgress {
            call_id,
            phase,
            detail,
            done,
            total,
        } => {
            writer
                .emit(Payload::ToolProgress(ToolCallProgress {
                    call_id,
                    phase,
                    detail,
                    done,
                    total,
                }))
                .await?;
        }
        RunSideEvent::MemoryWritten {
            action,
            outcome,
            note,
            entry_id,
            reason,
        } => {
            writer
                .emit(Payload::MemoryWritten(MemoryWritten {
                    action,
                    outcome,
                    note,
                    entry_id: entry_id.unwrap_or_default(),
                    reason: reason.unwrap_or_default(),
                }))
                .await?;
        }
    }
    Ok(())
}
