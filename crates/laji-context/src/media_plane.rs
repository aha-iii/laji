//! Media Plane 编排：调用 `laji-media` facade，不直接 IO。

use laji_core::{MediaBundle, MediaHint, MediaLimits, ModelConfig, VisionFallbackMode};
use laji_media::{
    detect_existing_image_paths, resolve_run_media, strip_detected_image_paths,
    FrameExtractConfig, RunMediaInput,
};

use crate::ContextHints;

/// 与 Run 绑定的 Media Plane 参数；由 runtime 从 config + 当前 model 组装。
#[derive(Debug, Clone)]
pub struct MediaPlaneOptions {
    pub model: ModelConfig,
    pub limits: MediaLimits,
    pub vision_fallback: VisionFallbackMode,
    pub detect_paths_in_prompt: bool,
    /// 视频抽帧参数；来自 `[context.media]`。
    pub frames: FrameExtractConfig,
}

pub fn resolve_media_for_run(
    workspace: &std::path::Path,
    hints: &ContextHints,
    user_prompt: &str,
    opts: &MediaPlaneOptions,
) -> (MediaBundle, String) {
    let input = RunMediaInput {
        media_hints: hints.media.clone(),
        explicit_paths: hints.explicit_paths.clone(),
        user_prompt: user_prompt.to_string(),
        detect_paths_in_prompt: opts.detect_paths_in_prompt,
    };
    let bundle = resolve_run_media(
        workspace,
        &input,
        &opts.model,
        &opts.limits,
        opts.vision_fallback,
        &opts.frames,
    );
    let user_text = if opts.detect_paths_in_prompt {
        let detected = detect_existing_image_paths(workspace, user_prompt);
        strip_detected_image_paths(user_prompt, &detected)
    } else {
        user_prompt.to_string()
    };
    (bundle, user_text)
}
