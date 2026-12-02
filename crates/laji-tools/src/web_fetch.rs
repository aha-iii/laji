//! `builtin:web_fetch`：抓取公开 HTTP(S) URL 并返回 Markdown 友好纯文本。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{Tool, ToolDefinition, ToolInvocationResult, ToolKind, WebToolsSection};
use serde::Deserialize;

use crate::web_util::{fetch_text, http_client, max_response_bytes, validate_public_http_url};
use crate::{err_output, ok_output, parse_args};

pub struct WebFetchTool {
    cfg: WebToolsSection,
}

impl WebFetchTool {
    pub fn new(cfg: WebToolsSection) -> Self {
        Self { cfg }
    }
}

#[derive(Deserialize)]
struct Args {
    url: String,
}

#[async_trait]
impl Tool for WebFetchTool {
    fn name(&self) -> &str {
        "builtin:web_fetch"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Fetch a public HTTP(S) URL and return readable text (HTML converted to plain text). Private/loopback URLs are blocked.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "Absolute http(s) URL to fetch" }
                },
                "required": ["url"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let url = validate_public_http_url(&args.url)?;
        let client = http_client(self.cfg.fetch_timeout_ms);
        let max_bytes = max_response_bytes(&self.cfg);
        match fetch_text(&client, &url, max_bytes).await {
            Ok(fetched) => {
                if fetched.text.trim().is_empty() {
                    return Ok(err_output("fetched page is empty"));
                }
                let note = if fetched.truncated {
                    let total = fetched
                        .total_bytes
                        .map(|n| format!(" of {n}"))
                        .unwrap_or_default();
                    format!(
                        "> note: response truncated; kept the first {max_bytes} bytes{total}.\n\n"
                    )
                } else {
                    String::new()
                };
                Ok(ok_output(format!(
                    "# Fetched: {url}\n\n{note}{text}",
                    text = fetched.text
                )))
            }
            Err(e) => Ok(err_output(e.to_string())),
        }
    }
}
