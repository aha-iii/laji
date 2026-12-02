//! `builtin:rename_file`：移动 / 重命名单个文件，走 PatchSet 以获得 checkpoint 快照。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use laji_edit::{FileOp, PatchSet};
use serde::Deserialize;

use crate::edit_common::{preview_patchset, run_patchset};
use crate::parse_args;

pub struct RenameFileTool;

#[derive(Deserialize)]
struct Args {
    from: String,
    to: String,
}

impl Args {
    fn patchset(&self) -> PatchSet {
        PatchSet {
            ops: vec![FileOp::Rename {
                from: self.from.clone(),
                to: self.to.clone(),
            }],
        }
    }
}

#[async_trait]
impl Tool for RenameFileTool {
    fn name(&self) -> &str {
        "builtin:rename_file"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Move or rename a single file inside the workspace. `to` must not exist; its parent directories are created. Does not update references in other files.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "from": { "type": "string" },
                    "to": { "type": "string" }
                },
                "required": ["from", "to"]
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
