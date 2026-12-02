//! `builtin:app_eval`：在 Laji 桌面渲染进程里求值一个表达式。
//!
//! 走宿主桥 `/debug/eval` → `webContents.executeJavaScript`。与菜单里既有的
//! 选区逻辑（`apps/laji-agent/src/main/menu.ts`）是同一条能力，只是暴露给了 agent。
//! 会执行任意 JS，因此 `ToolKind::Execute`（需要审批）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use serde::Deserialize;
use serde_json::json;

use crate::host_bridge;
use crate::{err_output, ok_output, parse_args, truncate_output};

const EVAL_TIMEOUT_MS: u64 = 15_000;

pub struct AppEvalTool;

#[derive(Deserialize)]
struct Args {
    expression: String,
    #[serde(default)]
    target: Option<String>,
}

#[async_trait]
impl Tool for AppEvalTool {
    fn name(&self) -> &str {
        "builtin:app_eval"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Evaluate an expression inside the running Laji desktop renderer and return its value. Use it to read live DOM/computed styles, inspect renderer state, or check a hypothesis that static reading cannot settle. Executes arbitrary JavaScript in the app window, so it requires approval. The last expression is the result; promises are awaited.".into(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "expression": {
                        "type": "string",
                        "description": "JavaScript to evaluate in the renderer. Async/await and promises are supported."
                    },
                    "target": {
                        "type": "string",
                        "description": "Renderer target id; omit for the main window"
                    }
                },
                "required": ["expression"]
            }),
            kind: ToolKind::Execute,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        if args.expression.trim().is_empty() {
            return Ok(err_output("expression must not be empty"));
        }
        let body = json!({ "expression": args.expression, "target": args.target });
        match host_bridge::post("/debug/eval", &body, EVAL_TIMEOUT_MS).await {
            Ok(value) => Ok(ok_output(truncate_output(render(&value)))),
            Err(msg) => Ok(err_output(msg)),
        }
    }
}

fn render(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => "undefined".to_string(),
        serde_json::Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strings_render_raw_and_objects_render_pretty() {
        assert_eq!(render(&json!("selection length 81")), "selection length 81");
        assert!(render(&json!({ "overflow": "visible" })).contains("\"overflow\""));
    }

    #[test]
    fn null_means_no_return_value() {
        assert_eq!(render(&serde_json::Value::Null), "undefined");
    }
}
