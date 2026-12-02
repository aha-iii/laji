//! `builtin:edit_notebook`：编辑 Jupyter `.ipynb` 单元格（Code 面 Repo 工具）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    resolve_in_workspace, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{err_output, ok_output, parse_args};

pub struct EditNotebookTool;

#[derive(Deserialize)]
struct Args {
    path: String,
    /// 0-based cell index。
    cell_idx: u32,
    /// `replace` | `insert` | `delete`
    #[serde(default = "default_mode")]
    mode: String,
    /// 新单元格源码（replace/insert）。
    #[serde(default)]
    new_source: Option<String>,
    /// `code` | `markdown`（insert 时可选）。
    #[serde(default)]
    cell_type: Option<String>,
}

fn default_mode() -> String {
    "replace".into()
}

#[derive(Serialize, Deserialize)]
struct Notebook {
    #[serde(default)]
    cells: Vec<NotebookCell>,
    #[serde(flatten)]
    rest: Value,
}

#[derive(Serialize, Deserialize, Clone)]
struct NotebookCell {
    cell_type: String,
    #[serde(default)]
    source: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    metadata: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    outputs: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution_count: Option<Value>,
}

#[async_trait]
impl Tool for EditNotebookTool {
    fn name(&self) -> &str {
        "builtin:edit_notebook"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Edit a Jupyter notebook (.ipynb): replace, insert, or delete a cell by index. Source is plain text; newlines are preserved.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative .ipynb path" },
                    "cell_idx": { "type": "integer", "description": "0-based cell index" },
                    "mode": { "type": "string", "enum": ["replace", "insert", "delete"], "description": "Edit mode (default replace)" },
                    "new_source": { "type": "string", "description": "Cell source for replace/insert" },
                    "cell_type": { "type": "string", "enum": ["code", "markdown"], "description": "Cell type for insert (default code)" }
                },
                "required": ["path", "cell_idx"]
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
        if !args.path.ends_with(".ipynb") {
            return Ok(err_output("path must be a .ipynb notebook"));
        }
        let path = resolve_in_workspace(workspace, &args.path)?;
        let raw = match std::fs::read_to_string(&path) {
            Ok(s) => s,
            Err(e) => return Ok(err_output(format!("cannot read {}: {e}", args.path))),
        };
        let mut nb: Notebook = match serde_json::from_str(&raw) {
            Ok(n) => n,
            Err(e) => return Ok(err_output(format!("invalid notebook JSON: {e}"))),
        };
        let idx = args.cell_idx as usize;
        let mode = args.mode.trim().to_ascii_lowercase();

        match mode.as_str() {
            "replace" => {
                let Some(src) = args.new_source else {
                    return Ok(err_output("new_source required for replace"));
                };
                if idx >= nb.cells.len() {
                    return Ok(err_output(format!(
                        "cell_idx {idx} out of range ({} cells)",
                        nb.cells.len()
                    )));
                }
                nb.cells[idx].source = source_value(&src);
                if let Some(ct) = args.cell_type.as_deref() {
                    nb.cells[idx].cell_type = match normalize_cell_type(ct) {
                        Ok(v) => v,
                        Err(r) => return Ok(r),
                    };
                }
            }
            "insert" => {
                let src = args.new_source.unwrap_or_default();
                let cell_type =
                    match normalize_cell_type(args.cell_type.as_deref().unwrap_or("code")) {
                        Ok(v) => v,
                        Err(r) => return Ok(r),
                    };
                let is_code = cell_type == "code";
                let cell = NotebookCell {
                    cell_type,
                    source: source_value(&src),
                    metadata: Some(json!({})),
                    outputs: if is_code { Some(json!([])) } else { None },
                    execution_count: if is_code { Some(Value::Null) } else { None },
                };
                if idx > nb.cells.len() {
                    return Ok(err_output(format!(
                        "cell_idx {idx} out of range for insert ({} cells)",
                        nb.cells.len()
                    )));
                }
                nb.cells.insert(idx, cell);
            }
            "delete" => {
                if idx >= nb.cells.len() {
                    return Ok(err_output(format!(
                        "cell_idx {idx} out of range ({} cells)",
                        nb.cells.len()
                    )));
                }
                nb.cells.remove(idx);
            }
            other => return Ok(err_output(format!("unknown mode `{other}`"))),
        }

        let out = serde_json::to_string_pretty(&nb)
            .map_err(|e| laji_core::AgentError::Tool(format!("serialize notebook: {e}")))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        std::fs::write(&path, out.as_bytes())
            .map_err(|e| laji_core::AgentError::Tool(format!("write notebook: {e}")))?;
        Ok(ok_output(format!(
            "Notebook `{}` updated ({mode} cell {idx}); now {} cell(s).",
            args.path,
            nb.cells.len()
        )))
    }
}

fn source_value(src: &str) -> Value {
    if src.contains('\n') {
        let lines: Vec<&str> = src.split_inclusive('\n').collect();
        Value::Array(lines.into_iter().map(|l| json!(l)).collect())
    } else {
        json!(src)
    }
}

fn normalize_cell_type(raw: &str) -> Result<String, ToolInvocationResult> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "code" => Ok("code".into()),
        "markdown" | "md" => Ok("markdown".into()),
        other => Err(err_output(format!("unsupported cell_type `{other}`"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ToolRegistry;

    #[tokio::test]
    async fn replace_notebook_cell() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("nb.ipynb"),
            r#"{"cells":[{"cell_type":"code","source":["print(1)\n"],"metadata":{},"outputs":[],"execution_count":null}],"nbformat":4,"nbformat_minor":5}"#,
        )
        .unwrap();
        let ws = laji_core::validate_workspace_root(&tmp.path().to_string_lossy()).unwrap();
        let r = ToolRegistry::builtin()
            .invoke(
                "builtin:edit_notebook",
                r#"{"path":"nb.ipynb","cell_idx":0,"mode":"replace","new_source":"print(2)"}"#,
                &ws,
            )
            .await
            .unwrap();
        assert!(r.ok, "{}", r.output);
        let saved = std::fs::read_to_string(tmp.path().join("nb.ipynb")).unwrap();
        assert!(saved.contains("print(2)"));
    }
}
