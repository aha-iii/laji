//! 工具参数解析辅助。

use laji_core::{AgentError, AgentResult, SubagentSpawnRequest};

use crate::spec::truncate_description;

pub fn parse_spawn_request(arguments_json: &str) -> AgentResult<SubagentSpawnRequest> {
    serde_json::from_str(arguments_json)
        .map_err(|e| AgentError::Tool(format!("invalid subagent arguments: {e}")))
}

pub fn ui_description(req: &SubagentSpawnRequest) -> String {
    match req
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(d) => truncate_description(d, 160),
        None => truncate_description(&req.task, 80),
    }
}
