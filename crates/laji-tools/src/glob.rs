use std::path::Path;

use async_trait::async_trait;
use globset::GlobBuilder;
use laji_core::{
    resolve_read_path, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    LOCATE_DEFAULT_MAX_ENTRIES,
};
use serde::Deserialize;

use crate::limits::clamp_max_results;
use crate::walk::{relative, walker};
use crate::{err_output, ok_output, parse_args};

const DEFAULT_MAX_RESULTS: u32 = LOCATE_DEFAULT_MAX_ENTRIES;

pub struct GlobTool;

#[derive(Deserialize)]
struct Args {
    pattern: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    max_results: Option<u32>,
}

#[async_trait]
impl Tool for GlobTool {
    fn name(&self) -> &str {
        "builtin:glob"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Find files by glob pattern (e.g. `**/*.rs`, `src/**/test_*.py`), respecting .gitignore. Returns paths relative to workspace root, most recently modified first.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string" },
                    "path": { "type": "string", "description": "Subdirectory to search (default: workspace root)" },
                    "max_results": { "type": "integer", "description": "Default 200" }
                },
                "required": ["pattern"]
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
        let root = match &args.path {
            Some(p) => resolve_read_path(workspace, p)?,
            None => workspace.to_path_buf(),
        };
        // 无目录分隔的模式（`*.rs`）按 Cursor 习惯视为递归匹配。
        let pattern = if args.pattern.contains('/') {
            args.pattern.clone()
        } else {
            format!("**/{}", args.pattern)
        };
        let matcher = match GlobBuilder::new(&pattern).literal_separator(true).build() {
            Ok(g) => g.compile_matcher(),
            Err(e) => return Ok(err_output(format!("invalid glob {:?}: {e}", args.pattern))),
        };
        let max = clamp_max_results(args.max_results, DEFAULT_MAX_RESULTS);

        let mut hits: Vec<(std::time::SystemTime, String)> = Vec::new();
        for entry in walker(&root, None).flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let rel = relative(&root, entry.path());
            if matcher.is_match(&rel) {
                let mtime = entry
                    .metadata()
                    .and_then(|m| m.modified().map_err(Into::into))
                    .unwrap_or(std::time::UNIX_EPOCH);
                hits.push((mtime, relative(workspace, entry.path())));
            }
        }
        hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let total = hits.len();
        let mut out: String = hits
            .into_iter()
            .take(max)
            .map(|(_, p)| p)
            .collect::<Vec<_>>()
            .join("\n");
        if total > max {
            out.push_str(&format!("\n[... {} more matches ...]", total - max));
        }
        if out.is_empty() {
            out = "no matches".into();
        }
        Ok(ok_output(out))
    }
}
