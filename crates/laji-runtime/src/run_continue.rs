//! Continue Working · 续跑 user prompt（与桌面 `SILENT_CONTINUE_PROMPT = "continue"` 对齐）。
//!
//! 存储的 `RunRecord.user_prompt` 仍为 wire 值 `continue`（UI 可隐藏气泡）；
//! Loop 收到展开后的指令，让模型接着未完成任务而不是开新话题。

use std::collections::{HashMap, HashSet};

use laji_core::{AgentResult, ChatMessage, Role, RunRecord, RunStatus, SessionStore};

const UNKNOWN_TOOL_OUTCOME: &str = "[Daemon recovery: execution outcome unknown]";

pub(crate) const VERIFY_INTERRUPTED_TOOLS: &str = "[Recovery verification] A prior tool may have \
    made changes before the daemon stopped. Use local read-only evidence to check what took effect. \
    Report what is confirmed, what is unknown, and any action that needs the user's decision. \
    Do not retry the interrupted action in this turn.";

pub(crate) const RECOVERY_READ_TOOLS: &[&str] = &[
    "builtin:read_file",
    "builtin:grep",
    "builtin:glob",
    "builtin:list_dir",
];

pub(crate) fn needs_tool_verification(history: &[ChatMessage]) -> bool {
    let Some(index) = history
        .iter()
        .rposition(|message| message.role == Role::Assistant)
    else {
        return false;
    };
    history[index + 1..].iter().any(|message| {
        message.role == Role::Tool && message.content.starts_with(UNKNOWN_TOOL_OUTCOME)
    })
}

#[derive(Default)]
enum ToolProgress {
    #[default]
    NotStarted,
    Started,
    Finished { ok: bool, output: String },
    Ambiguous,
}

/// Restore just the incomplete trailing tool batch. Messages already committed by the
/// loop win over event previews. A cursor ties events to this exact batch, even when the
/// model has reused a call ID. Legacy histories without a cursor are treated as uncertain.
pub(crate) fn reconcile_interrupted_tool_batch(
    store: &dyn SessionStore,
    run_id: &str,
    messages: &mut Vec<ChatMessage>,
) -> AgentResult<bool> {
    let Some(index) = messages
        .iter()
        .rposition(|message| message.role == Role::Assistant)
    else {
        return Ok(false);
    };
    let assistant = &messages[index];
    let Some(calls) = assistant.tool_calls.as_ref().filter(|calls| !calls.is_empty()) else {
        return Ok(false);
    };
    let start = index + 1;
    let end = start
        + messages[start..]
            .iter()
            .take_while(|m| m.role == Role::Tool)
            .count();
    let present: HashSet<_> = messages[start..end]
        .iter()
        .filter_map(|message| message.tool_call_id.as_deref())
        .collect();
    if calls.iter().all(|call| present.contains(call.id.as_str())) {
        return Ok(false);
    }

    let mut states = HashMap::new();
    for call in calls {
        states
            .entry(call.id.as_str())
            .and_modify(|entry: &mut (&str, ToolProgress)| entry.1 = ToolProgress::Ambiguous)
            .or_insert((call.name.as_str(), ToolProgress::NotStarted));
    }
    if let Some(mut after) = assistant.tool_batch_after_seq {
        loop {
            let events = store.list_events_page(run_id, after, 256)?;
            if events.is_empty() {
                break;
            }
            for event in events {
                after = event.event_seq;
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&event.payload_json) else {
                    continue;
                };
                let Some((tool, state)) = value["call_id"].as_str().and_then(|id| states.get_mut(id))
                else {
                    continue;
                };
                match value["type"].as_str() {
                    Some("tool_started") => {
                        *state = if value["tool"].as_str() == Some(*tool)
                            && matches!(state, ToolProgress::NotStarted)
                        {
                            ToolProgress::Started
                        } else {
                            ToolProgress::Ambiguous
                        };
                    }
                    Some("tool_finished") => {
                        *state = match (&*state, value["ok"].as_bool(), value["output"].as_str()) {
                            (ToolProgress::Started, Some(ok), Some(output)) => {
                                ToolProgress::Finished { ok, output: output.into() }
                            }
                            _ => ToolProgress::Ambiguous,
                        };
                    }
                    _ => {}
                }
            }
        }
    }

    let mut recovered = Vec::new();
    let mut emitted = present;
    for call in calls {
        if !emitted.insert(call.id.as_str()) {
            continue;
        }
        let output = match states.remove(call.id.as_str()).map(|(_, state)| state) {
            Some(ToolProgress::Finished { ok: true, output }) => output,
            Some(ToolProgress::Finished { ok: false, output }) => {
                format!("{UNKNOWN_TOOL_OUTCOME} The tool reported failure before shutdown.\n{output}")
            }
            Some(ToolProgress::NotStarted) if assistant.tool_batch_after_seq.is_some() => {
                "[Daemon recovery: the tool was not dispatched before shutdown]".into()
            }
            _ => format!("{UNKNOWN_TOOL_OUTCOME} Confirm the effect before any retry."),
        };
        recovered.push(ChatMessage::tool_result(&call.id, output));
    }
    messages.splice(end..end, recovered);
    Ok(true)
}

/// Desktop / client silent resume token (`run-continue.ts`).
pub fn is_silent_continue_prompt(prompt: &str) -> bool {
    prompt.trim().eq_ignore_ascii_case("continue")
}

/// Loop 用的 user 消息：从历史与 todos 继续同一任务。
pub fn silent_continuation_prompt(parent: &RunRecord) -> String {
    let stop = match parent.status {
        RunStatus::Cancelled => "The user stopped the run",
        RunStatus::Completed => "The run paused after hitting a budget limit",
        RunStatus::Failed => {
            let task =
                if is_silent_continue_prompt(&parent.user_prompt) || parent.user_prompt.is_empty() {
                    String::new()
                } else {
                    format!("\nOriginal request: {}", parent.user_prompt)
                };
            return format!("[Resume] The previous run ended with an error. Continue the same task \
                from the persisted history and tool results. Use recorded results before planning \
                any new tool calls. Verify the effects of failed or uncertain operations before \
                retrying them.{task}");
        }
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
