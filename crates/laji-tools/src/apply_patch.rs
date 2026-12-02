//! `builtin:apply_patch`：单文件 search/replace（兼容旧参数形态），内部走 PatchSet。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use laji_edit::{FileOp, Hunk, PatchSet};
use serde::Deserialize;

use crate::edit_common::{preview_patchset, run_patchset, MAX_CALL_CONTENT_BYTES};
use crate::parse_args;

pub struct ApplyPatchTool;

#[derive(Deserialize)]
struct Args {
    path: String,
    hunks: Vec<Hunk>,
}

impl Args {
    fn patchset(&self) -> PatchSet {
        PatchSet {
            ops: vec![FileOp::Replace {
                path: self.path.clone(),
                hunks: self.hunks.clone(),
            }],
        }
    }
}

#[async_trait]
impl Tool for ApplyPatchTool {
    fn name(&self) -> &str {
        "builtin:apply_patch"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Edit an existing file with search/replace hunks. Each `old` should match exactly once (include enough \
                 surrounding lines to be unique) unless replace_all=true; small whitespace/indentation differences are \
                 tolerated and reported. All hunks are validated before anything is written; on any failure the file is \
                 left untouched. One call may add at most {MAX_CALL_CONTENT_BYTES} bytes of new text (~{} tokens) across \
                 its `new` sides — for a long document send one section per call. For several files at once use \
                 builtin:edit_files.",
                MAX_CALL_CONTENT_BYTES / 4
            ),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "hunks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old": { "type": "string", "description": "Exact text to find" },
                                "new": { "type": "string", "description": "Replacement text" },
                                "replace_all": { "type": "boolean" }
                            },
                            "required": ["old", "new"]
                        }
                    }
                },
                "required": ["path", "hunks"]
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
        let hunks = args.hunks.len();
        run_patchset(&args.patchset(), workspace, |applied| {
            match applied.files.first() {
                Some(f) => format!(
                    "patched {} ({hunks} hunks, +{} -{} lines)",
                    f.change.path, f.change.added_lines, f.change.removed_lines
                ),
                None => "no changes (old and new identical)".into(),
            }
        })
    }

    async fn preview(&self, arguments_json: &str, workspace: &Path) -> Option<String> {
        let args: Args = parse_args(arguments_json).ok()?;
        preview_patchset(&args.patchset(), workspace)
    }
}
