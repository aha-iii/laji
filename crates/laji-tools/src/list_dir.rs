use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    resolve_read_path, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    LOCATE_DEFAULT_MAX_ENTRIES,
};
use serde::Deserialize;

use crate::walk::{relative, walker};
use crate::{err_output, ok_output, parse_args};

/// 单次列出的条目上限（Evidence::Locate）；超过提示模型缩小范围。
const MAX_ENTRIES: usize = LOCATE_DEFAULT_MAX_ENTRIES as usize;

pub struct ListDirTool;

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    path: Option<String>,
    /// 递归深度；1 = 仅直接子项（默认）。
    #[serde(default)]
    depth: Option<u32>,
}

#[async_trait]
impl Tool for ListDirTool {
    fn name(&self) -> &str {
        "builtin:list_dir"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "List files and directories under a path (respects .gitignore). Directories end with `/`.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Directory relative to workspace root (default: root)" },
                    "depth": { "type": "integer", "description": "Recursion depth, 1 = direct children (default 1, max 5)" }
                }
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let dir = match &args.path {
            Some(p) => resolve_read_path(workspace, p)?,
            None => workspace.to_path_buf(),
        };
        if !dir.is_dir() {
            return Ok(err_output(format!(
                "{} is not a directory",
                args.path.unwrap_or_default()
            )));
        }
        let depth = args.depth.unwrap_or(1).clamp(1, 5) as usize;

        let mut entries: Vec<String> = Vec::new();
        let mut truncated = false;
        for entry in walker(&dir, Some(depth)).flatten() {
            if entry.depth() == 0 {
                continue;
            }
            if entries.len() >= MAX_ENTRIES {
                truncated = true;
                break;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let mut rel = relative(&dir, entry.path());
            if is_dir {
                rel.push('/');
            }
            entries.push(rel);
        }
        entries.sort();
        let mut out = entries.join("\n");
        if truncated {
            out.push_str(&format!(
                "\n[... more than {MAX_ENTRIES} entries; narrow path or depth ...]"
            ));
        }
        if out.is_empty() {
            out = "(empty)".into();
        }
        Ok(ok_output(out))
    }
}
