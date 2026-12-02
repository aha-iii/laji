//! `builtin:delete_file`：删除单个文件（不删目录），走 PatchSet 以获得 checkpoint 快照。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use laji_edit::{FileOp, PatchSet};
use serde::Deserialize;

use crate::edit_common::{preview_patchset, run_patchset};
use crate::parse_args;

pub struct DeleteFileTool;

#[derive(Deserialize)]
struct Args {
    path: String,
}

impl Args {
    fn patchset(&self) -> PatchSet {
        PatchSet {
            ops: vec![FileOp::Delete {
                path: self.path.clone(),
            }],
        }
    }
}

#[async_trait]
impl Tool for DeleteFileTool {
    fn name(&self) -> &str {
        "builtin:delete_file"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Delete a single file inside the workspace. Directories are refused. The previous content is kept in the run checkpoint and can be restored.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        run_patchset(&args.patchset(), workspace, |applied| {
            applied.summary().trim_end().to_string()
        })
    }

    async fn preview(&self, arguments_json: &str, workspace: &Path) -> Option<String> {
        let args: Args = parse_args(arguments_json).ok()?;
        preview_patchset(&args.patchset(), workspace)
    }
}
