//! `subagent` / `async_subagent` 共用 schema 与参数校验。

use laji_core::SubagentSpawnRequest;

pub fn parameters_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "properties": {
            "task": {
                "type": "string",
                "description": "Complete self-contained task; the sub-agent does not see the parent conversation"
            },
            "description": {
                "type": "string",
                "description": "Short 3-5 word label for UI"
            },
            "mode": {
                "type": "string",
                "enum": ["sync", "async"],
                "description": "sync = block until sub-agent finishes (default); async = detached, returns child_run_id immediately"
            },
            "kind": {
                "type": "string",
                "enum": ["explore", "general"],
                "description": "explore = read-only tools (default); general = inherit parent approval mode"
            },
            "isolation": {
                "type": "string",
                "enum": ["handoff", "fork", "worktree", "fork_worktree", "remote"],
                "description": "handoff = empty history + handoff pack (default); fork = inherit parent messages; worktree = git worktree checkout; fork_worktree = fork history + worktree; remote = configured RuntimeBackend (local/docker/k8s)"
            },
            "max_turns": {
                "type": "integer",
                "description": "Optional cap on sub-agent model turns (cannot exceed daemon default)"
            },
            "preset": {
                "type": "string",
                "description": "Optional capability preset (see config [[capabilities.presets]])"
            },
            "agent": {
                "type": "string",
                "description": "Installed expert id from Enabled experts. Optional. Set only when Delegate when matches and Do not delegate when does not. On Chat surface, child runs with this expert's persona and mounted tools. Omit for off-repo/web-only tasks. Unknown ids fail."
            },
            "constraints": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Extra handoff constraints appended for the sub-agent"
            },
            "output": {
                "type": "string",
                "description": "What the sub-agent should return (format hint)"
            },
            "context_paths": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Extra workspace-relative paths to inject as L2 context"
            },
            "facts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string" },
                        "value": { "type": "string" }
                    },
                    "required": ["key", "value"]
                },
                "description": "Additional facts merged into the handoff pack"
            }
        },
        "required": ["task"]
    })
}

pub fn parse_spawn_args(arguments_json: &str) -> Result<SubagentSpawnRequest, String> {
    let req: SubagentSpawnRequest = serde_json::from_str(arguments_json)
        .map_err(|e| format!("invalid subagent arguments: {e}"))?;
    req.validate()?;
    Ok(req)
}
