//! Browser 工具：`browser_navigate` / `snapshot` / `click` / `type`（IDE 桥 Webview）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    AgentResult, BrowserToolsSection, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    ToolMediaOutcome, ToolMediaSource, WebToolsSection,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;

use crate::ide_bridge::{bridge_post, require_bridge};
use crate::web_util::{fetch_text, http_client, max_response_bytes, validate_public_http_url};
use crate::{err_output, ok_output, parse_args};

pub struct BrowserNavigateTool {
    browser: BrowserToolsSection,
    web: WebToolsSection,
    http: Client,
}

pub struct BrowserSnapshotTool {
    browser: BrowserToolsSection,
    http: Client,
}

pub struct BrowserClickTool {
    browser: BrowserToolsSection,
    http: Client,
}

pub struct BrowserTypeTool {
    browser: BrowserToolsSection,
    http: Client,
}

impl BrowserNavigateTool {
    pub fn new(browser: BrowserToolsSection, web: WebToolsSection) -> Self {
        let timeout_ms = browser.timeout_ms;
        Self {
            browser,
            web,
            http: http_client(timeout_ms),
        }
    }
}

impl BrowserSnapshotTool {
    pub fn new(browser: BrowserToolsSection) -> Self {
        let timeout_ms = browser.timeout_ms;
        Self {
            browser,
            http: http_client(timeout_ms),
        }
    }
}

impl BrowserClickTool {
    pub fn new(browser: BrowserToolsSection) -> Self {
        let timeout_ms = browser.timeout_ms;
        Self {
            browser,
            http: http_client(timeout_ms),
        }
    }
}

impl BrowserTypeTool {
    pub fn new(browser: BrowserToolsSection) -> Self {
        let timeout_ms = browser.timeout_ms;
        Self {
            browser,
            http: http_client(timeout_ms),
        }
    }
}

#[derive(Deserialize)]
struct NavigateArgs {
    url: String,
}

#[derive(Deserialize)]
struct ClickArgs {
    selector: String,
}

#[derive(Deserialize)]
struct TypeArgs {
    selector: String,
    text: String,
}

#[derive(Deserialize)]
struct SnapshotBody {
    url: String,
    title: String,
    text: String,
    /// IDE 桥可选：截图 workspace 相对路径。
    #[serde(default)]
    screenshot_path: String,
}

macro_rules! browser_tool_name {
    ($suffix:literal) => {
        concat!("builtin:browser_", $suffix)
    };
}

#[async_trait]
impl Tool for BrowserNavigateTool {
    fn name(&self) -> &str {
        browser_tool_name!("navigate")
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Open a URL in the IDE browser session and return a text snapshot of the page. Falls back to HTTP fetch when IDE bridge is unavailable.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "http(s) URL to open" }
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
    ) -> AgentResult<ToolInvocationResult> {
        let args: NavigateArgs = parse_args(arguments_json)?;
        let url = validate_public_http_url(&args.url)?;

        if let Ok(base) = require_bridge() {
            match bridge_post(
                &self.http,
                &base,
                "/browser/navigate",
                &json!({ "url": url.as_str() }),
            )
            .await
            {
                Ok(v) => {
                    if let Ok(body) = serde_json::from_value::<SnapshotBody>(v) {
                        maybe_register_browser_screenshot(&body.screenshot_path);
                        return Ok(ok_output(format_browser_snapshot(&body)));
                    }
                }
                Err(e) => tracing::warn!("browser navigate via IDE bridge failed: {e}"),
            }
        }

        match fetch_text(&self.http, &url, max_response_bytes(&self.web)).await {
            Ok(fetched) => Ok(ok_output(format!(
                "# Browser (fetch fallback): {url}\n\n{text}",
                url = url,
                text = fetched.text.chars().take(24_000).collect::<String>()
            ))),
            Err(e) => Ok(err_output(e.to_string())),
        }
    }
}

#[async_trait]
impl Tool for BrowserSnapshotTool {
    fn name(&self) -> &str {
        browser_tool_name!("snapshot")
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Return a text snapshot of the current IDE browser session (after browser_navigate).".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        _arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let base = match require_bridge() {
            Ok(b) => b,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let v = bridge_post(&self.http, &base, "/browser/snapshot", &json!({})).await?;
        let body: SnapshotBody = serde_json::from_value(v)
            .map_err(|e| laji_core::AgentError::Tool(format!("parse browser snapshot: {e}")))?;
        maybe_register_browser_screenshot(&body.screenshot_path);
        Ok(ok_output(format_browser_snapshot(&body)))
    }
}

#[async_trait]
impl Tool for BrowserClickTool {
    fn name(&self) -> &str {
        browser_tool_name!("click")
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Click an element in the IDE browser session by CSS selector.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector" }
                },
                "required": ["selector"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: ClickArgs = parse_args(arguments_json)?;
        let base = match require_bridge() {
            Ok(b) => b,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let v = bridge_post(
            &self.http,
            &base,
            "/browser/click",
            &json!({ "selector": args.selector }),
        )
        .await?;
        let msg = v
            .get("message")
            .and_then(|x| x.as_str())
            .unwrap_or("clicked");
        Ok(ok_output(msg.to_string()))
    }
}

#[async_trait]
impl Tool for BrowserTypeTool {
    fn name(&self) -> &str {
        browser_tool_name!("type")
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description:
                "Type text into an input element in the IDE browser session by CSS selector.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector" },
                    "text": { "type": "string", "description": "Text to enter" }
                },
                "required": ["selector", "text"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: TypeArgs = parse_args(arguments_json)?;
        let base = match require_bridge() {
            Ok(b) => b,
            Err(e) => return Ok(err_output(e.to_string())),
        };
        let v = bridge_post(
            &self.http,
            &base,
            "/browser/type",
            &json!({ "selector": args.selector, "text": args.text }),
        )
        .await?;
        let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("typed");
        Ok(ok_output(msg.to_string()))
    }
}

fn format_browser_snapshot(body: &SnapshotBody) -> String {
    let title = body.title.trim();
    let mut out = format!("# Browser: {}\n", body.url.trim());
    if !title.is_empty() {
        out.push_str(&format!("Title: {title}\n\n"));
    }
    out.push_str(body.text.trim());
    out
}

fn maybe_register_browser_screenshot(screenshot_path: &str) {
    let path = screenshot_path.trim();
    if path.is_empty() {
        return;
    }
    if !crate::tool_media::model_supports_vision() {
        return;
    }
    crate::tool_media::record_tool_media(ToolMediaOutcome {
        workspace_path: path.replace('\\', "/"),
        mime_type: "image/png".into(),
        source: ToolMediaSource::BrowserCapture,
    });
}
