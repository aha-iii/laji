//! 把一个远端 MCP 工具适配为 [`Tool`]。
//!
//! 命名：`mcp:<server>:<tool>`。策略规则可用 `tool:mcp:<server>:*` 整体放行 / 拒绝。
//!
//! 与 builtin 的关键差异：MCP server 不受 workspace 沙箱约束（它是独立进程，访问什么
//! 由它自己决定），因此 `workspace` 参数在这里**不**用于路径校验，只作为信息传递。
//! 这也是 `kind` 默认 `Execute`、需要审批的原因。

use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{
    prepare_tool_parameters_schema, AgentResult, Tool, ToolDefinition, ToolInvocationResult,
    ToolKind,
};
use serde_json::Value;
use tracing::warn;

use crate::client::{McpClient, McpError, RemoteTool};

pub struct McpTool {
    client: Arc<McpClient>,
    remote_name: String,
    definition: ToolDefinition,
}

impl McpTool {
    /// `server_kind` 来自配置；仅当 `trust_annotations` 且 server 声明 `readOnlyHint: true`
    /// 才降为 `ReadOnly`。注解只能**收紧**到只读，不能把只读配置放宽。
    pub fn new(
        client: Arc<McpClient>,
        remote: RemoteTool,
        server_kind: ToolKind,
        trust_annotations: bool,
    ) -> Self {
        let read_only_hint = remote
            .annotations
            .as_ref()
            .and_then(|a| a.read_only_hint)
            .unwrap_or(false);
        let kind = if trust_annotations && read_only_hint {
            ToolKind::ReadOnly
        } else {
            server_kind
        };
        let name = format!("mcp:{}:{}", client.server_name(), remote.name);
        let description = remote
            .description
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .unwrap_or("")
            .to_string();
        Self {
            client,
            remote_name: remote.name,
            definition: ToolDefinition {
                name,
                description,
                parameters_schema: prepare_tool_parameters_schema(remote.input_schema),
                kind,
            },
        }
    }
}

#[async_trait]
impl Tool for McpTool {
    fn name(&self) -> &str {
        &self.definition.name
    }

    fn definition(&self) -> ToolDefinition {
        self.definition.clone()
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &std::path::Path,
    ) -> AgentResult<ToolInvocationResult> {
        let arguments: Value = if arguments_json.trim().is_empty() {
            Value::Object(Default::default())
        } else {
            match serde_json::from_str(arguments_json) {
                Ok(v @ Value::Object(_)) => v,
                Ok(_) => return Ok(err_result("arguments must be a JSON object")),
                Err(e) => return Ok(err_result(format!("invalid JSON arguments: {e}"))),
            }
        };

        match self.client.call_tool(&self.remote_name, arguments).await {
            Ok(result) => {
                let text = result.render_text();
                let bytes = text.len() as u32;
                Ok(ToolInvocationResult {
                    ok: !result.is_error,
                    output: text,
                    output_bytes: bytes,
                })
            }
            // 远端不可用属于工具级失败：回灌模型让它换路径，而不是让整个 Run 失败。
            Err(e @ McpError::Closed) | Err(e @ McpError::Transport(_)) => {
                warn!(tool = %self.definition.name, error = %e, "mcp server unavailable");
                Ok(err_result(format!(
                    "MCP server '{}' unavailable: {e}",
                    self.client.server_name()
                )))
            }
            Err(e) => Ok(err_result(format!("MCP call failed: {e}"))),
        }
    }
}

/// 描述里最多列出的资源 / 模板条数；更多的只给总数，避免工具描述吃掉上下文预算。
const MAX_LISTED_RESOURCES: usize = 20;

/// `mcp:<server>:read_resource(uri)`：把 server 的 `resources/read` 暴露为只读工具。
/// 描述中列出可用的具体 URI 与 URI 模板，模型据此构造参数。
pub struct ReadResourceTool {
    client: Arc<McpClient>,
    definition: ToolDefinition,
}

impl ReadResourceTool {
    pub const TOOL_SUFFIX: &'static str = "read_resource";

    pub fn new(
        client: Arc<McpClient>,
        resources: &[crate::client::RemoteResource],
        templates: &[crate::client::RemoteResourceTemplate],
    ) -> Self {
        let server = client.server_name().to_string();
        let mut description = format!(
            "Read a resource exposed by the MCP server by URI. Returns its text content \
             (binary resources are summarized). Available resources ({}):",
            resources.len()
        );
        for r in resources.iter().take(MAX_LISTED_RESOURCES) {
            description.push_str(&format!("\n- {}", r.uri));
            if let Some(n) = r.name.as_deref().filter(|n| !n.is_empty()) {
                description.push_str(&format!(" — {n}"));
            }
            if let Some(d) = r.description.as_deref().filter(|d| !d.is_empty()) {
                description.push_str(&format!(": {}", d.trim()));
            }
        }
        if resources.len() > MAX_LISTED_RESOURCES {
            description.push_str(&format!(
                "\n- … {} more",
                resources.len() - MAX_LISTED_RESOURCES
            ));
        }
        if !templates.is_empty() {
            description.push_str(&format!(
                "\nURI templates ({}, RFC 6570; substitute the {{placeholders}}):",
                templates.len()
            ));
            for t in templates.iter().take(MAX_LISTED_RESOURCES) {
                description.push_str(&format!("\n- {}", t.uri_template));
                if let Some(d) = t.description.as_deref().filter(|d| !d.is_empty()) {
                    description.push_str(&format!(": {}", d.trim()));
                }
            }
        }
        Self {
            client,
            definition: ToolDefinition {
                name: format!("mcp:{server}:{}", Self::TOOL_SUFFIX),
                description,
                parameters_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "uri": { "type": "string", "description": "Resource URI (one of the listed URIs or an instantiated template)" }
                    },
                    "required": ["uri"]
                }),
                kind: ToolKind::ReadOnly,
            },
        }
    }
}

#[async_trait]
impl Tool for ReadResourceTool {
    fn name(&self) -> &str {
        &self.definition.name
    }

    fn definition(&self) -> ToolDefinition {
        self.definition.clone()
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &std::path::Path,
    ) -> AgentResult<ToolInvocationResult> {
        let uri = match serde_json::from_str::<Value>(arguments_json) {
            Ok(v) => match v.get("uri").and_then(Value::as_str) {
                Some(u) if !u.trim().is_empty() => u.trim().to_string(),
                _ => return Ok(err_result("missing required string argument: uri")),
            },
            Err(e) => return Ok(err_result(format!("invalid JSON arguments: {e}"))),
        };
        match self.client.read_resource(&uri).await {
            Ok(contents) => {
                let text = contents
                    .iter()
                    .map(|c| c.render_text())
                    .collect::<Vec<_>>()
                    .join("\n");
                let bytes = text.len() as u32;
                Ok(ToolInvocationResult {
                    ok: true,
                    output: text,
                    output_bytes: bytes,
                })
            }
            Err(e @ McpError::Closed) | Err(e @ McpError::Transport(_)) => {
                warn!(tool = %self.definition.name, error = %e, "mcp server unavailable");
                Ok(err_result(format!(
                    "MCP server '{}' unavailable: {e}",
                    self.client.server_name()
                )))
            }
            Err(e) => Ok(err_result(format!("MCP resources/read failed: {e}"))),
        }
    }
}

fn err_result(msg: impl Into<String>) -> ToolInvocationResult {
    let output: String = msg.into();
    ToolInvocationResult {
        ok: false,
        output_bytes: output.len() as u32,
        output,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::normalize_tool_parameters_schema;

    #[test]
    fn schema_normalization_fills_required_fields() {
        let s = normalize_tool_parameters_schema(serde_json::json!({}));
        assert_eq!(s["type"], "object");
        assert!(s["properties"].is_object());
        let s2 = normalize_tool_parameters_schema(Value::Null);
        assert_eq!(s2["type"], "object");
        let s3 = normalize_tool_parameters_schema(
            serde_json::json!({"type":"object","properties":{"a":{}}}),
        );
        assert_eq!(s3["properties"]["a"], serde_json::json!({}));
    }
}
