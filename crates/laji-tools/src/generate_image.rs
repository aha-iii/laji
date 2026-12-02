//! `builtin:generate_image`：OpenAI Images API 生成图片并写入 workspace。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    resolve_in_workspace, AgentResult, ImageToolsSection, Tool, ToolDefinition,
    ToolInvocationResult, ToolKind,
};
use reqwest::Client;
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

pub struct GenerateImageTool {
    cfg: ImageToolsSection,
    http: Client,
}

impl GenerateImageTool {
    pub fn new(cfg: ImageToolsSection) -> Self {
        Self {
            cfg,
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .unwrap_or_else(|_| Client::new()),
        }
    }
}

#[derive(Deserialize)]
struct Args {
    description: String,
    /// workspace 相对路径；默认 `.laji/generated/<timestamp>.png`
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<String>,
}

#[derive(Deserialize)]
struct OpenAiImageResponse {
    data: Vec<OpenAiImageItem>,
}

#[derive(Deserialize)]
struct OpenAiImageItem {
    b64_json: Option<String>,
    url: Option<String>,
}

#[async_trait]
impl Tool for GenerateImageTool {
    fn name(&self) -> &str {
        "builtin:generate_image"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Generate an image from a text description (OpenAI Images API) and save it under the workspace. Requires OPENAI_API_KEY or [tools.image].api_key.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "description": { "type": "string", "description": "Image prompt" },
                    "filename": { "type": "string", "description": "Optional workspace-relative output path (.png)" },
                    "size": { "type": "string", "enum": ["1024x1024", "1792x1024", "1024x1792"], "description": "Image size (default 1024x1024)" }
                },
                "required": ["description"]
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
        let prompt = args.description.trim();
        if prompt.is_empty() {
            return Ok(err_output("description must not be empty"));
        }
        let provider = self.cfg.provider.trim().to_ascii_lowercase();
        if provider != "openai" {
            return Ok(err_output(format!(
                "unsupported image provider `{provider}` (only openai)"
            )));
        }
        let key = openai_api_key(&self.cfg).ok_or_else(|| {
            laji_core::AgentError::Tool(
                "OpenAI API key not configured (OPENAI_API_KEY or [tools.image].api_key)".into(),
            )
        })?;

        let size = args.size.unwrap_or_else(|| "1024x1024".into());
        let body = serde_json::json!({
            "model": self.cfg.model,
            "prompt": prompt,
            "n": 1,
            "size": size,
            "response_format": "b64_json"
        });
        let resp = self
            .http
            .post("https://api.openai.com/v1/images/generations")
            .bearer_auth(key)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                laji_core::AgentError::Tool(format!("OpenAI image request failed: {e}"))
            })?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Ok(err_output(format!("OpenAI image HTTP {status}: {text}")));
        }
        let parsed: OpenAiImageResponse = resp.json().await.map_err(|e| {
            laji_core::AgentError::Tool(format!("parse OpenAI image response: {e}"))
        })?;
        let item = parsed
            .data
            .into_iter()
            .next()
            .ok_or_else(|| laji_core::AgentError::Tool("OpenAI returned no image".into()))?;

        let bytes = if let Some(b64) = item.b64_json {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .map_err(|e| laji_core::AgentError::Tool(format!("decode image base64: {e}")))?
        } else if let Some(url) = item.url {
            self.http
                .get(url)
                .send()
                .await
                .map_err(|e| laji_core::AgentError::Tool(format!("download image URL: {e}")))?
                .bytes()
                .await
                .map_err(|e| laji_core::AgentError::Tool(format!("read image bytes: {e}")))?
                .to_vec()
        } else {
            return Ok(err_output("OpenAI image response missing b64_json and url"));
        };

        let rel = args.filename.unwrap_or_else(|| {
            format!(
                "{}/img_{}.png",
                self.cfg.output_subdir.trim().trim_matches('/'),
                uuid::Uuid::new_v4()
            )
        });
        let rel = if rel.ends_with(".png") {
            rel
        } else {
            format!("{rel}.png")
        };
        let out_path = resolve_in_workspace(workspace, &rel)?;
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| laji_core::AgentError::Tool(format!("create output dir: {e}")))?;
        }
        std::fs::write(&out_path, &bytes)
            .map_err(|e| laji_core::AgentError::Tool(format!("write image file: {e}")))?;
        let rel_norm = rel.replace('\\', "/");
        if crate::tool_media::model_supports_vision() {
            crate::tool_media::record_tool_media(laji_core::ToolMediaOutcome {
                workspace_path: rel_norm.clone(),
                mime_type: "image/png".into(),
                source: laji_core::ToolMediaSource::GenerateImage,
            });
        }
        Ok(ok_output(format!(
            "Generated image saved to `{rel_norm}` ({} bytes).",
            bytes.len()
        )))
    }
}

fn openai_api_key(cfg: &ImageToolsSection) -> Option<String> {
    let from_cfg = cfg.api_key.trim();
    if !from_cfg.is_empty() {
        return Some(from_cfg.to_string());
    }
    std::env::var("OPENAI_API_KEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
}
