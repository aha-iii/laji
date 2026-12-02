//! `builtin:fix_lints`：经 IDE 桥应用 QuickFix 等 code action。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    AgentResult, LintsToolsSection, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;

use crate::ide_bridge::{bridge_post, require_bridge};
use crate::{err_output, ok_output, parse_args};

pub struct FixLintsTool {
    cfg: LintsToolsSection,
    http: Client,
}

impl FixLintsTool {
    pub fn new(cfg: LintsToolsSection) -> Self {
        Self {
            cfg,
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_else(|_| Client::new()),
        }
    }
}

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    severity: Option<String>,
    #[serde(default)]
    max_fixes: Option<u32>,
}

#[derive(Deserialize)]
struct FixResponse {
    #[serde(default)]
    fixed: u32,
    #[serde(default)]
    remaining: u32,
    #[serde(default)]
    messages: Vec<String>,
}

#[async_trait]
impl Tool for FixLintsTool {
    fn name(&self) -> &str {
        "builtin:fix_lints"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Apply IDE quick-fix code actions for linter/compiler diagnostics (Problems panel). Requires IDE bridge. Use after read_lints; re-run read_lints to verify.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Optional workspace-relative file filter" },
                    "severity": { "type": "string", "enum": ["error", "warning", "info"], "description": "Optional severity filter" },
                    "max_fixes": { "type": "integer", "description": "Max fixes to apply (default 20)" }
                }
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let base = match require_bridge() {
            Ok(b) => b,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let max_fixes = args.max_fixes.unwrap_or(20).clamp(1, 100);
        let body = json!({
            "path": args.path.filter(|s| !s.trim().is_empty()),
            "severity": args.severity.filter(|s| !s.trim().is_empty()),
            "max_fixes": max_fixes,
            "max_items": self.cfg.max_items,
        });
        let v = bridge_post(&self.http, &base, "/fix-lints", &body).await?;
        let resp: FixResponse = serde_json::from_value(v)
            .map_err(|e| laji_core::AgentError::Tool(format!("parse fix-lints response: {e}")))?;
        if resp.fixed == 0 && resp.remaining > 0 {
            return Ok(err_output(format!(
                "No auto-fixes applied; {remaining} diagnostic(s) remain",
                remaining = resp.remaining
            )));
        }
        let mut out = format!(
            "Applied {fixed} fix(es); {remaining} diagnostic(s) remain.",
            fixed = resp.fixed,
            remaining = resp.remaining
        );
        if !resp.messages.is_empty() {
            out.push_str("\n\n");
            out.push_str(&resp.messages.join("\n"));
        }
        Ok(ok_output(out))
    }
}
