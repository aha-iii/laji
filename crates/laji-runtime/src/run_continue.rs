//! Continue Working · 续跑 user prompt（与桌面 `SILENT_CONTINUE_PROMPT = "continue"` 对齐）。
//!
//! 存储的 `RunRecord.user_prompt` 仍为 wire 值 `continue`（UI 可隐藏气泡）；
//! Loop 收到展开后的指令，让模型接着未完成任务而不是开新话题。

use laji_core::{RunRecord, RunStatus};

/// Desktop / client silent resume token (`run-continue.ts`).
pub fn is_silent_continue_prompt(prompt: &str) -> bool {
    prompt.trim().eq_ignore_ascii_case("continue")
}

/// Loop 用的 user 消息：从历史与 todos 继续同一任务。
pub fn silent_continuation_prompt(parent: &RunRecord) -> String {
    let stop = match parent.status {
        RunStatus::Cancelled => "The user stopped the run",
        RunStatus::Completed => "The run paused after hitting a budget limit",
        RunStatus::Failed => "The previous run ended with an error",
        _ => "The previous run paused",
    };
    format!(
        "[Resume] {stop}. Continue the **same task** from where it left off. \
         Use the conversation history and any open todos. Take the next incomplete step \
         (for example finish reading a file, complete an in-progress tool, or the current todo). \
         Do not switch to an unrelated task or answer something the user did not ask for in this thread."
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{
        ApprovalMode, ModelConfig, RunBudget, RunKind, RunRecord, RunStatus, ToolSurface,
    };
    use std::path::PathBuf;

    fn sample_parent(status: RunStatus) -> RunRecord {
        RunRecord {
            run_id: "p1".into(),
            workspace_root: PathBuf::from("/w"),
            user_prompt: "task".into(),
            mode: 1,
            status,
            created_at_ms: 0,
            updated_at_ms: 0,
            budget: RunBudget::default(),
            model: ModelConfig::direct("openai_compatible", "test", ""),
            parent_run_id: None,
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Auto,
            kind: RunKind::Root,
            todos: vec![],
            preset: None,
            tool_surface: ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
        }
    }

    #[test]
    fn silent_token_matches_continue() {
        assert!(is_silent_continue_prompt("continue"));
        assert!(is_silent_continue_prompt(" Continue "));
        assert!(!is_silent_continue_prompt("continue reading"));
    }

    #[test]
    fn expanded_prompt_mentions_resume_and_same_task() {
        let p = silent_continuation_prompt(&sample_parent(RunStatus::Cancelled));
        assert!(p.contains("[Resume]"));
        assert!(p.contains("same task"));
        assert!(p.contains("stopped"));
    }
}
