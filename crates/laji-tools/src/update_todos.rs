//! `builtin:update_todos`：模型维护的任务清单。无文件副作用，只通过 `RunContext::publish`
//! 把整份列表交给 Loop（Loop 发 `TodosUpdated` 事件并写入 `runs.todos_json`）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    current_run, AgentResult, RunSideEvent, TodoItem, TodoStatus, Tool, ToolDefinition,
    ToolInvocationResult, ToolKind,
};
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

/// 单份清单条目上限；超过说明任务拆得过细，提示模型合并。
pub const MAX_TODOS: usize = 50;

pub struct UpdateTodosTool;

#[derive(Deserialize)]
struct Args {
    todos: Vec<TodoItem>,
}

#[async_trait]
impl Tool for UpdateTodosTool {
    fn name(&self) -> &str {
        "builtin:update_todos"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Replace your task list for this run (shown to the user as progress). Call it at the start of a multi-step task with every step as `pending`, mark the step you are working on `in_progress` (one at a time), and update to `completed` / `cancelled` as soon as a step finishes. Always send the full list, not a delta. List order is execution order: statuses must be `[completed|cancelled…][in_progress?][pending…]` — do not mark a later step completed while an earlier step is still `in_progress` or `pending`.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "todos": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string", "description": "Stable identifier, reused across updates" },
                                "content": { "type": "string", "description": "Short imperative description" },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] }
                            },
                            "required": ["id", "content", "status"]
                        }
                    }
                },
                "required": ["todos"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        if args.todos.len() > MAX_TODOS {
            return Ok(err_output(format!(
                "{} todos exceed the limit of {MAX_TODOS}; merge related steps",
                args.todos.len()
            )));
        }
        let mut seen = std::collections::HashSet::new();
        for t in &args.todos {
            if t.id.trim().is_empty() || t.content.trim().is_empty() {
                return Ok(err_output("every todo needs a non-empty id and content"));
            }
            if !seen.insert(t.id.as_str()) {
                return Ok(err_output(format!("duplicate todo id {:?}", t.id)));
            }
        }
        let in_progress = args
            .todos
            .iter()
            .filter(|t| t.status == TodoStatus::InProgress)
            .count();
        if in_progress > 1 {
            return Ok(err_output(format!(
                "only one todo may be `in_progress` (got {in_progress}); send the full list with a single active step"
            )));
        }
        if let Some(msg) = validate_todo_list_order(&args.todos) {
            return Ok(err_output(msg));
        }
        let summary = render_summary(&args.todos);
        match current_run() {
            Some(ctx) if ctx.publish(RunSideEvent::TodosUpdated(args.todos)) => {
                Ok(ok_output(summary))
            }
            // 没有 Loop 接收（测试 / 独立调用）：列表无处展示，但模型仍得到确认。
            _ => Ok(ok_output(format!(
                "{summary} (not displayed: no run context)"
            ))),
        }
    }
}

/// 清单须按执行顺序单调：`已完成/已取消…` → 至多一个 `进行中` → `待办…`。
/// 禁止在仍有更早 `进行中`/`待办` 时把后面一项标成 `completed`（截图里「2 进行中、3 已完成」即此类错误）。
pub fn validate_todo_list_order(todos: &[TodoItem]) -> Option<String> {
    #[derive(Copy, Clone, Eq, PartialEq)]
    enum Phase {
        LeadingDone,
        Active,
        TrailingPending,
    }
    let mut phase = Phase::LeadingDone;
    for (idx, t) in todos.iter().enumerate() {
        let row = idx + 1;
        match (phase, t.status) {
            (Phase::LeadingDone, TodoStatus::Completed | TodoStatus::Cancelled) => {}
            (Phase::LeadingDone, TodoStatus::InProgress) => phase = Phase::Active,
            (Phase::LeadingDone, TodoStatus::Pending) => phase = Phase::TrailingPending,
            (Phase::Active, TodoStatus::InProgress) => {}
            (Phase::Active, TodoStatus::Pending) => phase = Phase::TrailingPending,
            (Phase::Active, TodoStatus::Completed | TodoStatus::Cancelled) => {
                return Some(format!(
                    "todo list order invalid at row {row}: cannot mark {:?} completed/cancelled while an earlier step is still `in_progress` (finish or re-open the active step first)",
                    t.id
                ));
            }
            (Phase::TrailingPending, TodoStatus::Pending | TodoStatus::Cancelled) => {}
            (Phase::TrailingPending, TodoStatus::InProgress | TodoStatus::Completed) => {
                return Some(format!(
                    "todo list order invalid at row {row}: statuses must be `[completed|cancelled…][in_progress?][pending…]` in list order; fix step {:?}",
                    t.id
                ));
            }
        }
    }
    None
}

/// 回灌模型的一行统计：`3/5 done, in progress: <content>`。
pub fn render_summary(todos: &[TodoItem]) -> String {
    let done = todos
        .iter()
        .filter(|t| matches!(t.status, TodoStatus::Completed | TodoStatus::Cancelled))
        .count();
    let current: Vec<&str> = todos
        .iter()
        .filter(|t| t.status == TodoStatus::InProgress)
        .map(|t| t.content.as_str())
        .collect();
    let mut s = format!("todos updated: {done}/{} done", todos.len());
    if !current.is_empty() {
        s.push_str(&format!(", in progress: {}", current.join("; ")));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{RunContext, CURRENT_RUN};
    use std::sync::Arc;

    struct NoStore;
    impl laji_core::CheckpointStore for NoStore {
        fn begin(&self, _: &str, _: &Path, _: &str) -> AgentResult<String> {
            unreachable!()
        }
        fn snapshot(&self, _: &str, _: &str, _: Option<&[u8]>) -> AgentResult<()> {
            unreachable!()
        }
        fn get(&self, _: &str) -> AgentResult<laji_core::CheckpointInfo> {
            unreachable!()
        }
        fn list(&self, _: &str) -> AgentResult<Vec<laji_core::CheckpointInfo>> {
            unreachable!()
        }
        fn entries(&self, _: &str) -> AgentResult<Vec<laji_core::SnapshotEntry>> {
            unreachable!()
        }
    }

    const ARGS: &str = r#"{"todos":[
        {"id":"1","content":"read code","status":"completed"},
        {"id":"2","content":"edit loop","status":"in_progress"},
        {"id":"3","content":"run tests","status":"pending"}]}"#;

    #[tokio::test]
    async fn publishes_list_to_run_context_and_validates() {
        let tool = UpdateTodosTool;
        let ws = std::env::temp_dir();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = RunContext::new("r".into(), "cp".into(), Arc::new(NoStore)).with_side_events(tx);
        let r = CURRENT_RUN
            .scope(ctx, tool.invoke(ARGS, &ws))
            .await
            .unwrap();
        assert!(r.ok);
        assert_eq!(r.output, "todos updated: 1/3 done, in progress: edit loop");
        match rx.try_recv().unwrap() {
            RunSideEvent::TodosUpdated(list) => {
                assert_eq!(list.len(), 3);
                assert_eq!(list[1].status, TodoStatus::InProgress);
            }
            other => panic!("unexpected {other:?}"),
        }

        // 无 Run 上下文：仍返回确认，但标注未展示。
        let r = tool.invoke(ARGS, &ws).await.unwrap();
        assert!(r.ok && r.output.contains("not displayed"));

        let dup = r#"{"todos":[{"id":"1","content":"a","status":"pending"},{"id":"1","content":"b","status":"pending"}]}"#;
        let r = tool.invoke(dup, &ws).await.unwrap();
        assert!(!r.ok && r.output.contains("duplicate"));
        assert!(tool
            .invoke(
                r#"{"todos":[{"id":"1","content":"a","status":"later"}]}"#,
                &ws
            )
            .await
            .is_err());

        let two_active = r#"{"todos":[
            {"id":"1","content":"a","status":"in_progress"},
            {"id":"2","content":"b","status":"in_progress"}
        ]}"#;
        let r = tool.invoke(two_active, &ws).await.unwrap();
        assert!(!r.ok && r.output.contains("only one todo"));

        let skip_ahead = r#"{"todos":[
            {"id":"1","content":"skeleton","status":"completed"},
            {"id":"2","content":"config","status":"in_progress"},
            {"id":"3","content":"domain","status":"completed"},
            {"id":"4","content":"tenant","status":"pending"}
        ]}"#;
        let r = tool.invoke(skip_ahead, &ws).await.unwrap();
        assert!(!r.ok && r.output.contains("todo list order invalid"));
    }

    #[test]
    fn validate_todo_list_order_accepts_monotone_lists() {
        assert!(validate_todo_list_order(&[
            TodoItem {
                id: "1".into(),
                content: "a".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "2".into(),
                content: "b".into(),
                status: TodoStatus::InProgress,
            },
            TodoItem {
                id: "3".into(),
                content: "c".into(),
                status: TodoStatus::Pending,
            },
        ])
        .is_none());
        assert!(validate_todo_list_order(&[]).is_none());
    }
}
