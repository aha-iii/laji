//! 非 Vision 模型降级：Reject / PathOnly（Caption 在 runtime 接线 ModelClient）。

use laji_core::{ContentPart, MediaRejectReason, MediaRejection, VisionFallbackMode};

pub struct FallbackOutcome {
    pub parts: Vec<ContentPart>,
    pub rejections: Vec<MediaRejection>,
    pub metadata_lines: Vec<String>,
}

pub fn apply_vision_fallback(
    mode: VisionFallbackMode,
    image_paths: &[(String, String)],
) -> Result<FallbackOutcome, MediaRejection> {
    if image_paths.is_empty() {
        return Ok(FallbackOutcome {
            parts: Vec::new(),
            rejections: Vec::new(),
            metadata_lines: Vec::new(),
        });
    }
    match mode {
        VisionFallbackMode::Reject => {
            let first = &image_paths[0];
            Err(MediaRejection {
                path: first.0.clone(),
                reason: MediaRejectReason::VisionUnsupported,
                detail: "current model does not support vision; switch profile or set [model.vision_fallback].mode".into(),
            })
        }
        VisionFallbackMode::PathOnly => {
            let lines: Vec<String> = image_paths
                .iter()
                .map(|(p, mime)| {
                    format!("- `{p}`: image ({mime}); vision model required to view pixels")
                })
                .collect();
            Ok(FallbackOutcome {
                parts: Vec::new(),
                rejections: Vec::new(),
                metadata_lines: lines,
            })
        }
        VisionFallbackMode::Caption => {
            Err(MediaRejection {
                path: image_paths[0].0.clone(),
                reason: MediaRejectReason::VisionUnsupported,
                detail: "caption fallback runs in laji-runtime before resolve_run_media; if you see this, hints were not stripped".into(),
            })
        }
    }
}
