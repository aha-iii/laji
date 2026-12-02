//! `builtin:write_file`：新建 / 整文件覆盖（兼容旧参数形态），内部走 PatchSet。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    AgentResult, FileChangeKind, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};
use laji_edit::{FileOp, PatchSet};
use serde::Deserialize;

use crate::edit_common::{
    oversize_message, preview_patchset, run_patchset, MAX_CALL_CONTENT_BYTES,
};
use crate::{err_output, parse_args};

pub struct WriteFileTool;

#[derive(Deserialize)]
struct Args {
    path: String,
    content: String,
}

/// 内容超限时回灌模型的解释（`invoke` 与 `preview` 共用）。
fn size_limit_message(path: &str, bytes: usize) -> String {
    oversize_message(&format!("`{path}` content"), bytes)
}

impl Args {
    /// 旧语义：目标存在即覆盖。
    fn patchset(&self) -> PatchSet {
        PatchSet {
            ops: vec![FileOp::Create {
                path: self.path.clone(),
                content: self.content.clone(),
                overwrite: true,
            }],
        }
    }
}

#[async_trait]
impl Tool for WriteFileTool {
    fn name(&self) -> &str {
        "builtin:write_file"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Create or fully overwrite a text file inside the workspace (parent directories are created). \
                 Prefer builtin:apply_patch for edits to existing files. \
                 One call may add at most {MAX_CALL_CONTENT_BYTES} bytes of new content (~{} tokens); a larger call \
                 gets cut off mid-JSON at the model's output limit and nothing is written. For a long file, write a \
                 small skeleton first, then append one section per call with builtin:apply_patch.",
                MAX_CALL_CONTENT_BYTES / 4
            ),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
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
        if args.content.len() > MAX_CALL_CONTENT_BYTES {
            return Ok(err_output(format!(
                "rejected: {}",
                size_limit_message(&args.path, args.content.len())
            )));
        }
        let (bytes, lines) = (args.content.len(), args.content.lines().count());
        run_patchset(&args.patchset(), workspace, |applied| {
            match applied.files.first() {
                Some(f) => format!(
                    "{} {} ({bytes} bytes, {lines} lines)",
                    if f.change.kind == FileChangeKind::Created {
                        "created"
                    } else {
                        "overwrote"
                    },
                    f.change.path
                ),
                None => format!(
                    "{} unchanged (content identical)",
                    applied.unchanged.first().cloned().unwrap_or_default()
                ),
            }
        })
    }

    async fn preview(&self, arguments_json: &str, workspace: &Path) -> Option<String> {
        let args: Args = parse_args(arguments_json).ok()?;
        if args.content.len() > MAX_CALL_CONTENT_BYTES {
            return Some(format!(
                "(will fail) {}",
                size_limit_message(&args.path, args.content.len())
            ));
        }
        preview_patchset(&args.patchset(), workspace)
    }
}
