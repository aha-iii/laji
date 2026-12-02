//! workspace 内读图；字节上限校验。

use std::path::Path;

use laji_core::{resolve_read_path, AgentResult, MediaLimits, MediaRejectReason, ResolvedImage};

use crate::mime::{looks_like_svg, sniff_image_mime, VISION_MIMES};

pub fn resolve_image_file(
    workspace: &Path,
    rel_path: &str,
    mime_type: &str,
    limits: &MediaLimits,
) -> Result<ResolvedImage, (MediaRejectReason, String)> {
    let path = resolve_read_path(workspace, rel_path)
        .map_err(|e| (MediaRejectReason::PathEscape, e.to_string()))?;
    if !path.is_file() {
        return Err((
            MediaRejectReason::NotFound,
            format!("{rel_path}: not a file"),
        ));
    }
    let meta =
        std::fs::metadata(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    let len = meta.len() as usize;
    if len > limits.max_bytes_per_image {
        return Err((
            MediaRejectReason::OverBytes,
            format!("{len} bytes > max {}", limits.max_bytes_per_image),
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    // 白名单外的格式（svg、bmp、伪装扩展名的文本…）绝不能落成 `ContentPart::Image`：
    // 一旦写进 `run_messages`，之后每一轮的请求都会带着它重放，网关永远回 400。
    let Some(sniffed) = sniff_image_mime(&bytes) else {
        let detected = if looks_like_svg(&bytes) {
            "svg (vector source; read the XML as text)"
        } else {
            "unknown bytes"
        };
        return Err((
            MediaRejectReason::UnsupportedFormat,
            format!(
                "{rel_path}: declared {mime_type}, detected {detected}; provider accepts {} only",
                VISION_MIMES.join("/")
            ),
        ));
    };
    Ok(ResolvedImage {
        path: rel_path.replace('\\', "/"),
        mime_type: sniffed.to_string(),
        bytes,
    })
}

pub fn resolved_to_part(img: &ResolvedImage) -> laji_core::ContentPart {
    materialize_resolved(img)
}

/// 发 HTTP 前 materialize：WorkspacePath → InlineBase64。
pub fn materialize_resolved(img: &ResolvedImage) -> laji_core::ContentPart {
    use base64::Engine;
    laji_core::ContentPart::Image {
        mime_type: img.mime_type.clone(),
        source: laji_core::ImageSource::InlineBase64 {
            data: base64::engine::general_purpose::STANDARD.encode(&img.bytes),
        },
    }
}

pub fn read_all_for_materialize(
    workspace: &Path,
    part: &laji_core::ContentPart,
    limits: &MediaLimits,
) -> AgentResult<laji_core::ContentPart> {
    match part {
        laji_core::ContentPart::Image {
            mime_type: _,
            source: laji_core::ImageSource::InlineBase64 { .. },
        } => Ok(part.clone()),
        laji_core::ContentPart::Image {
            mime_type,
            source: laji_core::ImageSource::WorkspacePath { path },
        } => {
            let img =
                resolve_image_file(workspace, path, mime_type, limits).map_err(|(r, d)| {
                    laji_core::AgentError::Other(format!("media {path}: {} ({d})", r.as_str()))
                })?;
            Ok(materialize_resolved(&img))
        }
        other => Ok(other.clone()),
    }
}
