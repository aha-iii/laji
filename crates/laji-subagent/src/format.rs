//! 工具输出格式化。

use laji_core::{RunStatus, SubagentKind, SubagentSpawnMode};

pub fn format_sync_outcome(
    child_run_id: &str,
    kind: SubagentKind,
    status: RunStatus,
    summary: &str,
) -> String {
    let header = format!(
        "[sub-agent {child_run_id} ({}) {status:?}]\n",
        kind.as_str()
    );
    header + summary
}

pub fn format_async_started(child_run_id: &str, kind: SubagentKind, description: &str) -> String {
    format!(
        "[sub-agent {child_run_id} ({}) Running]\n\
         description: {description}\n\
         child_run_id={child_run_id}. Use builtin:list_subagents or builtin:wait_subagent before relying on results.\n\
         spawn_mode={}",
        kind.as_str(),
        SubagentSpawnMode::Detached.as_str()
    )
}
