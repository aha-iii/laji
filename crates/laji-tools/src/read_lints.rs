//! `builtin:read_lints`：经 IDE 桥读取工作区 Problems 诊断。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    current_run, AgentResult, LintsToolsSection, Tool, ToolDefinition, ToolInvocationResult,
    ToolKind,
};
use reqwest::Client;
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

pub struct ReadLintsTool {
    cfg: LintsToolsSection,
    http: Client,
}

impl ReadLintsTool {
    pub fn new(cfg: LintsToolsSection) -> Self {
        Self {
            cfg,
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(8))
                .build()
                .unwrap_or_else(|_| Client::new()),
        }
    }
}

#[derive(Deserialize)]
struct Args {
    /// 可选：只返回匹配该 workspace 相对路径的诊断。
    #[serde(default)]
    path: Option<String>,
    /// 可选：`error` | `warning` | `info`；空 = 全部（不含 hint）。
    #[serde(default)]
    severity: Option<String>,
}

#[derive(Deserialize)]
struct BridgeDiagnosticsResponse {
    #[serde(default)]
    diagnostics: Vec<BridgeDiagnostic>,
}

#[derive(Deserialize)]
struct BridgeDiagnostic {
    path: String,
    line: u32,
    column: u32,
    severity: String,
    message: String,
    #[serde(default)]
    source: String,
}

#[async_trait]
impl Tool for ReadLintsTool {
    fn name(&self) -> &str {
        "builtin:read_lints"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Read IDE linter/compiler diagnostics (Problems panel) for the workspace. Requires IDE bridge when connected; use after edits to verify fixes.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Optional workspace-relative file path filter" },
                    "severity": { "type": "string", "enum": ["error", "warning", "info"], "description": "Optional severity filter" }
                }
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let bridge = current_run()
            .and_then(|r| r.ide_bridge_url.clone())
            .filter(|u| !u.trim().is_empty());

        let Some(base) = bridge else {
            return Ok(err_output(
                "IDE bridge not connected; open the VS Code / IDE extension or use builtin:run_terminal to run linters",
            ));
        };

        let mut params = vec![("max", self.cfg.max_items.to_string())];
        if let Some(p) = args.path.as_deref().filter(|s| !s.trim().is_empty()) {
            params.push(("path", p.trim().to_string()));
        }
        if let Some(sev) = args.severity.as_deref().filter(|s| !s.trim().is_empty()) {
            params.push(("severity", sev.trim().to_string()));
        }
        let url = reqwest::Url::parse_with_params(
            &format!("{}/diagnostics", base.trim_end_matches('/')),
            &params
                .iter()
                .map(|(k, v)| (*k, v.as_str()))
                .collect::<Vec<_>>(),
        )
        .map_err(|e| laji_core::AgentError::Tool(format!("invalid diagnostics URL: {e}")))?;

        let resp =
            self.http.get(url).send().await.map_err(|e| {
                laji_core::AgentError::Tool(format!("diagnostics bridge failed: {e}"))
            })?;
        if !resp.status().is_success() {
            return Ok(err_output(format!(
                "diagnostics bridge HTTP {}",
                resp.status()
            )));
        }
        let body: BridgeDiagnosticsResponse = resp
            .json()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("parse diagnostics failed: {e}")))?;

        if body.diagnostics.is_empty() {
            return Ok(ok_output("No linter diagnostics reported.".into()));
        }

        let mut out = String::from("# Linter diagnostics\n\n");
        for d in body.diagnostics.iter().take(self.cfg.max_items) {
            let src = if d.source.is_empty() {
                String::new()
            } else {
                format!(" ({})", d.source)
            };
            out.push_str(&format!(
                "- [{sev}] `{path}`:{line}:{col}{src}: {msg}\n",
                sev = d.severity,
                path = d.path,
                line = d.line.max(1),
                col = d.column.max(1),
                msg = d.message.trim(),
            ));
        }
        Ok(ok_output(out.trim().to_string()))
    }
}
