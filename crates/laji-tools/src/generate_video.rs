//! `builtin:generate_video`：OpenRouter 异步视频 job（提交 → 轮询 → 下载落盘）。
//!
//! 与 `generate_image` 的关键差异：视频生成是**异步 job**，提交只拿到 job id，
//! 必须轮询到 `completed` 再下载。也因此它**不走** `tool_media` 的 Vision 回流
//! —— 模型看不了视频，落盘 + 返回路径就够了。

use std::path::Path;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use laji_core::{
    resolve_in_workspace, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    VideoToolsSection,
};
use reqwest::Client;
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

/// 单次请求墙钟上限的下限，避免配置成 0 直接整条链路失败。
const MIN_TIMEOUT_SECS: u64 = 30;

pub struct GenerateVideoTool {
    cfg: VideoToolsSection,
    http: Client,
}

impl GenerateVideoTool {
    pub fn new(cfg: VideoToolsSection) -> Self {
        Self {
            http: Client::builder()
                .timeout(Duration::from_secs(cfg.timeout_secs.max(MIN_TIMEOUT_SECS)))
                .build()
                .unwrap_or_else(|_| Client::new()),
            cfg,
        }
    }

    fn base_url(&self) -> String {
        let raw = self.cfg.base_url.trim().trim_end_matches('/');
        if raw.is_empty() {
            "https://openrouter.ai".into()
        } else {
            raw.to_string()
        }
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(self.cfg.timeout_secs.max(MIN_TIMEOUT_SECS))
    }

    fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.cfg.poll_interval_secs.max(1))
    }
}

#[derive(Deserialize)]
struct Args {
    description: String,
    /// workspace 相对路径；默认 `<output_subdir>/vid_<uuid>.mp4`
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    duration: Option<u32>,
    #[serde(default)]
    resolution: Option<String>,
    #[serde(default)]
    aspect_ratio: Option<String>,
    /// 覆盖 `[tools.video].model`
    #[serde(default)]
    model: Option<String>,
}

#[derive(Deserialize)]
struct JobResponse {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    unsigned_urls: Vec<String>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[async_trait]
impl Tool for GenerateVideoTool {
    fn name(&self) -> &str {
        "builtin:generate_video"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Generate a short video from a text prompt (OpenRouter async video job) and save it under the workspace. Requires OPENROUTER_API_KEY or [tools.video].api_key, plus a video model slug. Takes minutes: this call blocks until the job completes or times out.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "description": { "type": "string", "description": "Video prompt" },
                    "filename": { "type": "string", "description": "Optional workspace-relative output path (.mp4)" },
                    "duration": { "type": "integer", "description": "Clip length in seconds; provider-supported values only (e.g. 6)" },
                    "resolution": { "type": "string", "enum": ["480p", "720p", "1080p"], "description": "Output resolution" },
                    "aspect_ratio": { "type": "string", "enum": ["16:9", "9:16", "1:1"], "description": "Output aspect ratio" },
                    "model": { "type": "string", "description": "Override [tools.video].model" }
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
        let prompt = args.description.trim().to_string();
        if prompt.is_empty() {
            return Ok(err_output("description must not be empty"));
        }

        let model = args
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string)
            .or_else(|| {
                let m = self.cfg.model.trim();
                (!m.is_empty()).then(|| m.to_string())
            });
        let Some(model) = model else {
            return Ok(err_output(
                "no video model configured: set [tools.video].model or pass `model`",
            ));
        };

        let key = openrouter_api_key(&self.cfg).ok_or_else(|| {
            laji_core::AgentError::Tool(
                "OpenRouter API key not configured (OPENROUTER_API_KEY or [tools.video].api_key)"
                    .into(),
            )
        })?;

        let base = self.base_url();
        let started = Instant::now();

        let mut body = serde_json::json!({ "model": model, "prompt": prompt });
        if let Some(d) = args.duration {
            body["duration"] = serde_json::json!(d);
        }
        for (field, value) in [
            ("resolution", args.resolution),
            ("aspect_ratio", args.aspect_ratio),
        ] {
            if let Some(v) = value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
                body[field] = serde_json::json!(v);
            }
        }

        let resp = self
            .http
            .post(format!("{base}/api/v1/videos"))
            .bearer_auth(&key)
            .json(&body)
            .send()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("video submit failed: {e}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Ok(err_output(format!("video submit HTTP {status}: {text}")));
        }
        let submitted: JobResponse = resp.json().await.map_err(|e| {
            laji_core::AgentError::Tool(format!("parse video submit response: {e}"))
        })?;
        let Some(job_id) = submitted.id else {
            return Ok(err_output("video submit response missing job id"));
        };

        let deadline = started + self.timeout();
        let interval = self.poll_interval();
        let mut video_url: Option<String> = None;
        loop {
            if Instant::now() >= deadline {
                return Ok(err_output(format!(
                    "video job `{job_id}` timed out after {}s without completing",
                    self.cfg.timeout_secs.max(MIN_TIMEOUT_SECS)
                )));
            }
            tokio::time::sleep(interval).await;

            let poll = self
                .http
                .get(format!("{base}/api/v1/videos/{job_id}"))
                .bearer_auth(&key)
                .send()
                .await
                .map_err(|e| laji_core::AgentError::Tool(format!("video poll failed: {e}")))?;
            if !poll.status().is_success() {
                let status = poll.status();
                let text = poll.text().await.unwrap_or_default();
                return Ok(err_output(format!("video poll HTTP {status}: {text}")));
            }
            let job: JobResponse = poll.json().await.map_err(|e| {
                laji_core::AgentError::Tool(format!("parse video poll response: {e}"))
            })?;

            let status = job.status.clone().unwrap_or_default();
            match status.as_str() {
                "completed" | "succeeded" => {
                    video_url = job.unsigned_urls.into_iter().next();
                    break;
                }
                "failed" | "cancelled" => {
                    let detail = job
                        .error
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "no detail".into());
                    return Ok(err_output(format!(
                        "video job `{job_id}` ended as `{status}`: {detail}"
                    )));
                }
                _ => continue,
            }
        }

        let Some(url) = video_url else {
            return Ok(err_output(format!(
                "video job `{job_id}` completed without an output URL"
            )));
        };
        let bytes = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("download video failed: {e}")))?
            .bytes()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("read video bytes: {e}")))?
            .to_vec();

        let rel = args.filename.unwrap_or_else(|| {
            format!(
                "{}/vid_{}.mp4",
                self.cfg.output_subdir.trim().trim_matches('/'),
                uuid::Uuid::new_v4()
            )
        });
        let rel = if rel.ends_with(".mp4") {
            rel
        } else {
            format!("{rel}.mp4")
        };
        let out_path = resolve_in_workspace(workspace, &rel)?;
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| laji_core::AgentError::Tool(format!("create output dir: {e}")))?;
        }
        std::fs::write(&out_path, &bytes)
            .map_err(|e| laji_core::AgentError::Tool(format!("write video file: {e}")))?;

        let rel_norm = rel.replace('\\', "/");
        // 登记产出 → 下一轮 media 层会自动抽帧成图片回流，模型才能“看见”自己生成的片子。
        if crate::tool_media::model_supports_vision() {
            crate::tool_media::record_tool_media(laji_core::ToolMediaOutcome {
                workspace_path: rel_norm.clone(),
                mime_type: "video/mp4".into(),
                source: laji_core::ToolMediaSource::GenerateVideo,
            });
        }
        Ok(ok_output(format!(
            "Generated video saved to `{rel_norm}` ({} bytes, job `{job_id}`, {}s).",
            bytes.len(),
            started.elapsed().as_secs()
        )))
    }
}

fn openrouter_api_key(cfg: &VideoToolsSection) -> Option<String> {
    let from_cfg = cfg.api_key.trim();
    if !from_cfg.is_empty() {
        return Some(from_cfg.to_string());
    }
    std::env::var("OPENROUTER_API_KEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
}
