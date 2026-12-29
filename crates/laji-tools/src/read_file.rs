//! `builtin:read_file`：Read Contract 的读盘接线（页裁决只调 `laji_core::read_contract`）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    apply_char_budget, fact_footer, resolve_line_window, resolve_read_path, AgentResult, MediaKind,
    PageRequest, PageVerdict, ReadPageLimits, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    ToolMediaOutcome, ToolMediaSource, DEFAULT_READ_MAX_CHARS_PER_PATH, DEFAULT_READ_MIN_LIMIT,
    DEFAULT_READ_PAGE_MAX_CHARS, HARD_CAP_READ_LINES,
};
use laji_media::{classify_resolved, resolve_image_file};

use crate::tool_media::{media_limits, model_supports_vision, png_dimensions, record_tool_media};
use crate::walk::looks_binary;
use crate::{err_output, ok_output, parse_args};
use serde::Deserialize;

pub struct ReadFileTool {
    limits: ReadPageLimits,
}

impl Default for ReadFileTool {
    fn default() -> Self {
        Self {
            limits: ReadPageLimits::default(),
        }
    }
}

impl ReadFileTool {
    pub fn new(limits: ReadPageLimits) -> Self {
        Self { limits }
    }
}

#[derive(Deserialize)]
struct Args {
    path: String,
    #[serde(default)]
    offset: Option<u32>,
    #[serde(default)]
    limit: Option<u32>,
}

#[async_trait]
impl Tool for ReadFileTool {
    fn name(&self) -> &str {
        "builtin:read_file"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Read a UTF-8 text file inside the workspace. Output lines are prefixed with `LINE|`. \
                 Images on vision-capable runs return a short summary and attach the image for the model; \
                 non-image binary files are rejected. \
                 Pages are capped at {HARD_CAP_READ_LINES} lines and {DEFAULT_READ_PAGE_MAX_CHARS} chars per call, and \
                 `limit` below {DEFAULT_READ_MIN_LIMIT} is raised automatically while lines remain — so continue with \
                 `offset` on the unread line instead of re-reading a narrow window. \
                 A session may pull about {DEFAULT_READ_MAX_CHARS_PER_PATH} chars from one path in total; past that the \
                 host stops returning it, so search with `builtin:grep` and read only the hits."
            ),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path relative to workspace root (or absolute inside it)" },
                    "offset": { "type": "integer", "description": "1-based first line to return (default 1)" },
                    "limit": { "type": "integer", "description": "Max lines to return (default 200, hard cap 500)" }
                },
                "required": ["path"]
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
        let path = resolve_read_path(workspace, &args.path)?;
        if path.is_dir() {
            return Ok(err_output(format!(
                "{} is a directory; use builtin:list_dir",
                args.path
            )));
        }

        match classify_resolved(&path, &args.path, None) {
            Ok(MediaKind::Image { mime_type }) => {
                return read_image(workspace, &args.path, &mime_type)
            }
            Ok(_) => {}
            Err(e) => return Ok(err_output(format!("{}: {e}", args.path))),
        }

        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => return Ok(err_output(format!("cannot read {}: {e}", args.path))),
        };
        if looks_binary(&bytes) {
            return Ok(err_output(format!(
                "{} looks binary ({} bytes); refusing to read",
                args.path,
                bytes.len()
            )));
        }
        let content = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = content.lines().collect();
        let window = resolve_line_window(
            &self.limits,
            PageRequest {
                offset: args.offset,
                limit: args.limit,
            },
            lines.len() as u32,
        );
        let offset = window.offset as usize;
        if lines.is_empty() {
            if let Some(ctx) = laji_core::current_run() {
                ctx.attachment_versions.observe_page(&path, &bytes, 1, 0, 0);
            }
        }
        if offset > lines.len() {
            return Ok(ok_output(format!(
                "(file has {} lines; offset {} is past the end)",
                lines.len(),
                offset
            )));
        }
        let end = (offset - 1 + window.limit as usize).min(lines.len());
        let mut out: String = lines[offset - 1..end]
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{}|{l}", offset + i))
            .collect::<Vec<_>>()
            .join("\n");
        let mut shown_end = end as u32;
        match apply_char_budget(&self.limits, &window, out.chars().count()) {
            PageVerdict::Overflow { message } => return Ok(err_output(message)),
            PageVerdict::Ok {
                footer,
                truncate_to_chars,
                ..
            } => {
                if let Some(max_chars) = truncate_to_chars {
                    out = truncate_numbered_body(&out, max_chars);
                    shown_end = last_line_number(&out).unwrap_or(0);
                    if shown_end > 0 {
                        let mut parts = Vec::new();
                        if window.limit_raised {
                            parts.push(format!("limit raised to {}", window.limit));
                        }
                        parts.push(fact_footer(lines.len() as u32, window.offset, shown_end));
                        out.push('\n');
                        out.push_str(&parts.join("; "));
                    }
                } else if let Some(f) = footer {
                    out.push('\n');
                    out.push_str(&f);
                }
            }
        }
        if let Some(ctx) = laji_core::current_run() {
            if matches!(content, std::borrow::Cow::Borrowed(_)) {
                ctx.attachment_versions.observe_page(
                    &path,
                    &bytes,
                    window.offset,
                    shown_end,
                    lines.len() as u32,
                );
            }
        }
        Ok(ok_output(out))
    }
}

fn truncate_numbered_body(body: &str, max_chars: usize) -> String {
    if body.chars().count() <= max_chars {
        return body.to_string();
    }
    let mut acc = String::new();
    for line in body.lines() {
        let next = if acc.is_empty() {
            line.to_string()
        } else {
            format!("{acc}\n{line}")
        };
        if next.chars().count() > max_chars {
            break;
        }
        acc = next;
    }
    acc
}

fn last_line_number(body: &str) -> Option<u32> {
    body.lines().rev().find_map(|line| {
        line.split_once('|')
            .and_then(|(n, _)| n.trim().parse().ok())
    })
}

fn read_image(
    workspace: &Path,
    rel_path: &str,
    mime_type: &str,
) -> AgentResult<ToolInvocationResult> {
    if !model_supports_vision() {
        return Ok(err_output(format!(
            "Cannot read image `{rel_path}`: current model does not support vision. \
             Switch to a vision-capable profile, attach with --image, or enable [model.vision_fallback]."
        )));
    }
    let limits = media_limits();
    match resolve_image_file(workspace, rel_path, mime_type, &limits) {
        Ok(img) => {
            record_tool_media(ToolMediaOutcome {
                workspace_path: rel_path.replace('\\', "/"),
                // 用嗅探出的真实 mime，而不是扩展名推出来的那个。
                mime_type: img.mime_type.clone(),
                source: ToolMediaSource::ReadFile,
            });
            let summary = if let Some((w, h)) = png_dimensions(&img.bytes) {
                format!("Read image: {rel_path} ({w}x{h}, {mime_type})")
            } else {
                format!(
                    "Read image: {rel_path} ({} bytes, {mime_type})",
                    img.bytes.len()
                )
            };
            Ok(ok_output(summary))
        }
        Err((reason, detail)) => Ok(err_output(format!(
            "Cannot read image `{rel_path}`: {} ({detail})",
            reason.as_str()
        ))),
    }
}
