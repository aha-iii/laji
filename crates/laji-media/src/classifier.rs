//! 路径 → [`MediaKind`]；Text / Image / Archive / Binary / Directory。

use std::path::Path;

use laji_core::{resolve_in_workspace, MediaKind};

use crate::archive::classify_archive_format;
use crate::mime::{is_image_extension, is_image_mime, is_known_video_mime, is_video_extension, mime_from_path};

/// 前 8 KiB 含 NUL 视为二进制（与 `laji-tools::walk::looks_binary` 一致）。
pub fn looks_binary(bytes: &[u8]) -> bool {
    let probe = bytes.len().min(8 * 1024);
    bytes[..probe].contains(&0)
}

/// 根据 workspace 内路径分类；`mime_hint` 来自客户端或嗅探。
pub fn classify_path(
    workspace: &Path,
    rel_path: &str,
    mime_hint: Option<&str>,
) -> Result<MediaKind, String> {
    let resolved = resolve_in_workspace(workspace, rel_path).map_err(|e| e.to_string())?;
    classify_resolved(&resolved, rel_path, mime_hint)
}

/// 与 [`classify_path`] 相同，但基于**已解析的绝对路径**（调用方自行完成边界校验）。
///
/// `display_path` 仅用于取扩展名与报错文案，可以是工作区相对路径或绝对路径。
pub fn classify_resolved(
    resolved: &Path,
    display_path: &str,
    mime_hint: Option<&str>,
) -> Result<MediaKind, String> {
    if !resolved.exists() {
        return Err("not found".into());
    }
    if resolved.is_dir() {
        return Ok(MediaKind::Directory);
    }
    if let Some(m) = mime_hint.filter(|m| !m.is_empty()) {
        if is_image_mime(m) {
            return Ok(MediaKind::Image {
                mime_type: m.to_string(),
            });
        }
        if is_known_video_mime(m) {
            return Ok(MediaKind::Video {
                mime_type: m.to_string(),
            });
        }
    }
    if let Some(ext) = resolved.extension().and_then(|e| e.to_str()) {
        if is_image_extension(ext) {
            let mime = mime_from_path(display_path).unwrap_or_else(|| "image/png".into());
            return Ok(MediaKind::Image { mime_type: mime });
        }
        if is_video_extension(ext) {
            let mime = mime_from_path(display_path).unwrap_or_else(|| "video/mp4".into());
            return Ok(MediaKind::Video { mime_type: mime });
        }
        if let Some(fmt) = classify_archive_format(ext) {
            return Ok(MediaKind::Archive { format: fmt });
        }
    }
    let bytes = std::fs::read(resolved).map_err(|e| e.to_string())?;
    if looks_binary(&bytes) {
        return Ok(MediaKind::Binary);
    }
    Ok(MediaKind::Text)
}
