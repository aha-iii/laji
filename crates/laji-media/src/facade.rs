//! Media Plane 门面：`ContextHints` + prompt → [`MediaBundle`].

use std::collections::HashSet;
use std::path::Path;

use laji_core::{
    ContentPart, ImageSource, MediaBundle, MediaHint, MediaKind, MediaLimits, MediaRejectReason,
    MediaRejection, MediaSource, ModelConfig, VisionFallbackMode,
};

use crate::archive::{archive_metadata_line, classify_archive_format};
use crate::budget::apply_image_budget;
use crate::classifier::classify_path;
use crate::fallback::apply_vision_fallback;
use crate::mime::{is_video_extension, is_video_mime, mime_from_path};
use crate::path_detect::detect_existing_image_paths;
use crate::resolver::{resolve_image_file_fitted, resolved_to_part};
use crate::video::{extract_frames, frames_dir_for, FrameExtractConfig};

/// Run 级 media 输入（由 laji-context 从 `ContextHints` 组装）。
#[derive(Debug, Clone, Default)]
pub struct RunMediaInput {
    pub media_hints: Vec<MediaHint>,
    pub explicit_paths: Vec<String>,
    pub user_prompt: String,
    pub detect_paths_in_prompt: bool,
}

/// 解析一次 Run 的全部媒体附件。
pub fn resolve_run_media(
    workspace: &Path,
    input: &RunMediaInput,
    model: &ModelConfig,
    limits: &MediaLimits,
    vision_fallback: VisionFallbackMode,
    frames: &FrameExtractConfig,
) -> MediaBundle {
    let max_images = if model.max_images_per_request > 0 {
        model.max_images_per_request as usize
    } else {
        limits.max_images
    };

    let mut image_queue: Vec<(String, String, String)> = Vec::new(); // path, mime, source label
    let mut text_paths = Vec::new();
    let mut metadata_lines = Vec::new();
    let mut rejections = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for hint in &input.media_hints {
        let mime = if hint.mime_type.is_empty() {
            mime_from_path(&hint.path).unwrap_or_else(|| "image/png".into())
        } else {
            hint.mime_type.clone()
        };
        if is_video_mime(&mime) || is_video_extension(ext_of(&hint.path)) {
            push_video_frames(
                workspace,
                &hint.path,
                frames,
                &mut image_queue,
                &mut seen,
                &mut metadata_lines,
                &mut rejections,
            );
        } else {
            push_image(
                &mut image_queue,
                &mut seen,
                hint.path.clone(),
                mime,
                hint.source.as_str(),
            );
        }
    }

    for path in &input.explicit_paths {
        match classify_path(workspace, path, None) {
            Ok(MediaKind::Image { mime_type }) => push_image(
                &mut image_queue,
                &mut seen,
                path.clone(),
                mime_type,
                "user",
            ),
            Ok(MediaKind::Video { .. }) => push_video_frames(
                workspace,
                path,
                frames,
                &mut image_queue,
                &mut seen,
                &mut metadata_lines,
                &mut rejections,
            ),
            Ok(MediaKind::Text) => text_paths.push(path.clone()),
            Ok(MediaKind::Directory) => text_paths.push(path.clone()),
            Ok(MediaKind::Archive { format }) => {
                if let Ok(resolved) = laji_core::resolve_in_workspace(workspace, path) {
                    let bytes = std::fs::metadata(&resolved).map(|m| m.len()).unwrap_or(0);
                    metadata_lines.push(archive_metadata_line(path, format, bytes));
                }
            }
            Ok(MediaKind::Binary) => {
                metadata_lines.push(format!("- `{path}`: binary, not inlined"));
            }
            Err(e) => {
                rejections.push(MediaRejection {
                    path: path.clone(),
                    reason: MediaRejectReason::NotFound,
                    detail: e,
                });
            }
        }
    }

    if input.detect_paths_in_prompt {
        for path in detect_existing_image_paths(workspace, &input.user_prompt) {
            let mime = mime_from_path(&path).unwrap_or_else(|| "image/png".into());
            push_image(&mut image_queue, &mut seen, path, mime, "prompt_path");
        }
    }

    if !model.supports_vision && !image_queue.is_empty() {
        let paths: Vec<(String, String)> = image_queue
            .iter()
            .map(|(p, m, _)| (p.clone(), m.clone()))
            .collect();
        match apply_vision_fallback(vision_fallback, &paths) {
            Ok(fb) => {
                metadata_lines.extend(fb.metadata_lines);
                rejections.extend(fb.rejections);
                return MediaBundle {
                    inline_parts: Vec::new(),
                    text_paths,
                    metadata_lines,
                    rejections,
                };
            }
            Err(r) => {
                rejections.push(r);
                return MediaBundle {
                    inline_parts: Vec::new(),
                    text_paths,
                    metadata_lines,
                    rejections,
                };
            }
        }
    }

    let mut candidates: Vec<(String, ContentPart, u64)> = Vec::new();
    for (path, mime, _source) in image_queue {
        // 超限图先降采样再判字节：直接拒掉等于把“自己压图”丢回给用户。
        match resolve_image_file_fitted(workspace, &path, &mime, limits) {
            Ok(img) => {
                let bytes = img.bytes.len() as u64;
                candidates.push((path, resolved_to_part(&img), bytes));
            }
            Err((reason, detail)) => {
                rejections.push(MediaRejection {
                    path,
                    reason,
                    detail,
                });
            }
        }
    }

    let budget = apply_image_budget(candidates, limits, max_images);
    rejections.extend(budget.rejections);

    MediaBundle {
        inline_parts: budget.parts,
        text_paths,
        metadata_lines,
        rejections,
    }
}

/// 去重后入 image_queue；路径统一成正斜杠，避免 `seen` 被 `a\\b` / `a/b` 重复计入。
fn push_image(
    image_queue: &mut Vec<(String, String, String)>,
    seen: &mut HashSet<String>,
    path: String,
    mime: String,
    source: &str,
) {
    let norm = path.replace('\\', "/");
    if !seen.insert(norm.clone()) {
        return;
    }
    image_queue.push((norm, mime, source.to_string()));
}

fn ext_of(path: &str) -> &str {
    path.rsplit('.').next().unwrap_or("")
}

/// 视频 → 代表帧：抽帧后每帧当普通图片入队，后面的降采样、预算裁剪、
/// 非 Vision 模型兑底全部复用现成逻辑，不需要视频专属分支。
fn push_video_frames(
    workspace: &Path,
    path: &str,
    frames: &FrameExtractConfig,
    image_queue: &mut Vec<(String, String, String)>,
    seen: &mut HashSet<String>,
    metadata_lines: &mut Vec<String>,
    rejections: &mut Vec<MediaRejection>,
) {
    let dir = frames_dir_for(path);
    match extract_frames(workspace, path, &dir, frames) {
        Ok(rels) => {
            let count = rels.len();
            for rel in rels {
                push_image(image_queue, seen, rel, "image/jpeg".into(), "video_frame");
            }
            let max_edge = if frames.max_edge == 0 { 1280 } else { frames.max_edge };
            metadata_lines.push(format!(
                "- `{path}`: video — {count} 张代表帧已作为图片附加（长边 ≤ {max_edge}）"
            ));
        }
        Err(detail) => {
            // 抽帧失败不能只报给界面：模型有能力自己补（查 ffmpeg → 下一个 → 自己抽帧 → read_file 看图），
            // 但它先得知道“有这段录屏、挂在哪儿”。这行会成 `# Media attachments` 里的一个条目。
            rejections.push(MediaRejection {
                path: path.to_string(),
                reason: MediaRejectReason::UnsupportedFormat,
                detail: detail.clone(),
            });
            metadata_lines.push(format!(
                "- `{path}`: 视频未能展开（{detail}）。需要看画面的话，可以自己处理：先跑 `ffmpeg -version` 确认有无解码器，缺就下载一份静态 ffmpeg 到可执行目录，用它抽几帧（如 `-vf fps=1/10 -frames:v 6 frame_%02d.jpg`）再用 read_file 读图；没看到帧之前不要描述视频内容。"
            ));
        }
    }
}

/// 将 message 内 `WorkspacePath` images materialize 为 base64（发 provider 前）。
pub fn materialize_images(
    workspace: &Path,
    parts: &[ContentPart],
    limits: &MediaLimits,
) -> Vec<ContentPart> {
    parts
        .iter()
        .filter_map(|p| match p {
            ContentPart::Text { .. } => Some(p.clone()),
            ContentPart::Image {
                mime_type,
                source: ImageSource::InlineBase64 { .. },
            } => Some(p.clone()),
            ContentPart::Image {
                mime_type,
                source: ImageSource::WorkspacePath { path },
            } => match resolve_image_file_fitted(workspace, path, mime_type, limits) {
                Ok(img) => Some(crate::resolver::materialize_resolved(&img)),
                Err(_) => None,
            },
        })
        .collect()
}
