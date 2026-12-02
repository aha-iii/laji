//! 按字符 offset/limit 读取 Side spill 落盘文件（JSON 单行友好）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    is_tool_results_artifact_rel_path, resolve_in_workspace, AgentResult, Tool, ToolDefinition,
    ToolInvocationResult, ToolKind, READ_TOOL_ARTIFACT, TOOL_RESULTS_SUBDIR,
};
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

#[derive(Deserialize)]
struct Args {
    path: String,
    #[serde(default)]
    offset: Option<u32>,
    #[serde(default)]
    limit: Option<u32>,
}

const DEFAULT_CHAR_LIMIT: usize = 8_000;
const MAX_CHAR_LIMIT: usize = 32_000;

pub struct ReadToolArtifactTool;

#[async_trait]
impl Tool for ReadToolArtifactTool {
    fn name(&self) -> &str {
        READ_TOOL_ARTIFACT
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: READ_TOOL_ARTIFACT.into(),
            description: "Read a persisted Side tool output (MCP/shell/web spill) by workspace-relative path under .laji/tool-results/, using UTF-8 char offset and limit. New spills use .json (pretty when the tool returned JSON); legacy .txt still works.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative path, e.g. .laji/tool-results/{session}/{call_id}.json" },
                    "offset": { "type": "integer", "description": "Char offset from start (default 0)" },
                    "limit": { "type": "integer", "description": "Max chars to return (default 8000, max 32000)" }
                },
                "required": ["path"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = match parse_args(arguments_json) {
            Ok(a) => a,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let rel = args.path.trim();
        if !is_tool_results_artifact_rel_path(rel) {
            return Ok(err_output(format!(
                "path must be under {TOOL_RESULTS_SUBDIR}/ (got {rel})"
            )));
        }
        let abs = match resolve_in_workspace(workspace, rel) {
            Ok(p) => p,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let text = match std::fs::read_to_string(&abs) {
            Ok(t) => t,
            Err(e) => return Ok(err_output(format!("read artifact: {e}"))),
        };
        let offset = args.offset.unwrap_or(0) as usize;
        let limit = args
            .limit
            .map(|v| v as usize)
            .unwrap_or(DEFAULT_CHAR_LIMIT)
            .min(MAX_CHAR_LIMIT);
        if offset >= text.chars().count() {
            return Ok(ok_output(format!(
                "artifact empty at offset {offset} (total {} chars)",
                text.chars().count()
            )));
        }
        let slice: String = text.chars().skip(offset).take(limit).collect();
        let total = text.chars().count();
        let end = offset + slice.chars().count();
        let footer = if end < total {
            format!("\n… showing char {offset}–{end} of {total}; use offset={end} for more")
        } else {
            String::new()
        };
        Ok(ok_output(format!("{slice}{footer}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_guard() {
        assert!(is_tool_results_artifact_rel_path(
            ".laji/tool-results/s/c.txt"
        ));
        assert!(is_tool_results_artifact_rel_path(
            ".nerve/tool-results/s/c.txt"
        ));
        assert!(!is_tool_results_artifact_rel_path("src/main.rs"));
    }
}
