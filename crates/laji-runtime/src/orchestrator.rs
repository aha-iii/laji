//! 多 Agent 编排：根 Run id 解析。
//!
//! 子任务结论的流转**不在这里**——它由 `subagent.rs::summarize` 取子 run 的最终回复，
//! 作为 `SubagentOutcome.summary` 随工具返回值直接交给父 agent。

use laji_core::{AgentResult, SessionStore};

/// 沿 `parent_run_id` 链解析根 Run id。
pub fn resolve_root_run_id(store: &dyn SessionStore, run_id: &str) -> AgentResult<String> {
    let mut current = run_id.to_string();
    loop {
        let run = store.get_run(&current)?;
        match run.parent_run_id {
            Some(parent) if !parent.is_empty() => current = parent,
            _ => return Ok(current),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{ModelConfig, RunBudget, RunKind, RunRecord, RunStatus, SessionStore};
    use laji_store::SqliteStore;
    use std::sync::Arc;

    #[test]
    fn resolves_root_through_parent_chain() {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        SessionStore::migrate(store.as_ref()).unwrap();
        let root = "root-run";
        let child = "child-run";
        for (id, parent) in [(root, None), (child, Some(root))] {
            store
                .create_run(&RunRecord {
                    run_id: id.into(),
                    workspace_root: "/tmp/ws".into(),
                    user_prompt: "t".into(),
                    mode: 1,
                    status: RunStatus::Completed,
                    created_at_ms: 0,
                    updated_at_ms: 0,
                    budget: RunBudget::default(),
                    model: ModelConfig {
                        profile: "test".into(),
                        provider: "mock".into(),
                        model_id: "mock".into(),
                        ..ModelConfig::direct("mock", "mock", "")
                    },
                    parent_run_id: parent.map(str::to_string),
                    fork_from_run_id: None,
                    approval_mode: Default::default(),
                    kind: RunKind::Root,
                    todos: Vec::new(),
                    preset: None,
                    tool_surface: laji_core::ToolSurface::Code,
                    expert: String::new(),
                    schedule_job_id: None,
                    sandbox_policy: laji_core::SandboxPolicy::Unspecified,
                })
                .unwrap();
        }
        assert_eq!(resolve_root_run_id(store.as_ref(), child).unwrap(), root);
    }
}
