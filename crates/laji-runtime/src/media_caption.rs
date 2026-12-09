//! Vision caption fallback：非 Vision 主模型时用 `caption_profile` 描述图片，注入 L2 元数据。

use std::collections::HashSet;
use std::path::Path;

use futures::StreamExt;
use laji_context::ContextHints;
use laji_core::{
    AgentError, AgentResult, ChatMessage, MediaKind, ModelChunk, ModelClient, ModelConfig,
    ModelRouter, ModelStream, VisionFallbackMode, VisionFallbackSection,
};
use laji_media::{
    classify_path, detect_existing_image_paths, materialize_resolved, mime_from_path,
    resolve_image_file_fitted, strip_detected_image_paths,
};

const CAPTION_SYSTEM: &str = "Describe this image briefly for a software engineering assistant. \
Focus on visible UI, code, errors, and readable text. Reply in one short paragraph.";

/// 收集 Run 首轮需 caption 的图片（media hints + explicit_paths + prompt 嗅探）。
pub fn collect_image_paths_for_caption(
    workspace: &Path,
    hints: &ContextHints,
    user_prompt: &str,
    detect_paths_in_prompt: bool,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |path: String, mime: String| {
        let norm = path.replace('\\', "/");
        if seen.insert(norm.clone()) {
            out.push((norm, mime));
        }
    };
    for h in &hints.media {
        let mime = if h.mime_type.is_empty() {
            mime_from_path(&h.path).unwrap_or_else(|| "image/png".into())
        } else {
            h.mime_type.clone()
        };
        push(h.path.clone(), mime);
    }
    for p in &hints.explicit_paths {
        if p.starts_with("skill:") || p.starts_with("sym:") || p.starts_with("range:") {
            continue;
        }
        if let Ok(MediaKind::Image { mime_type }) = classify_path(workspace, p, None) {
            push(p.clone(), mime_type);
        }
    }
    if detect_paths_in_prompt {
        for path in detect_existing_image_paths(workspace, user_prompt) {
            let mime = mime_from_path(&path).unwrap_or_else(|| "image/png".into());
            push(path, mime);
        }
    }
    out
}

/// Caption 成功后从 hints 移除图片，避免 facade 再次走 VisionFallback::Caption。
pub fn strip_image_paths_from_hints(workspace: &Path, mut hints: ContextHints) -> ContextHints {
    hints.media.clear();
    hints.explicit_paths.retain(|p| {
        if p.starts_with("skill:") || p.starts_with("sym:") || p.starts_with("range:") {
            return true;
        }
        !matches!(
            classify_path(workspace, p, None),
            Ok(MediaKind::Image { .. })
        )
    });
    hints
}

/// 用 caption profile 逐张描述图片，返回 L2 `media_metadata_lines` 条目。
pub async fn caption_images_for_fallback(
    model_client: &dyn ModelClient,
    router: &ModelRouter,
    vision_fallback: &VisionFallbackSection,
    limits: laji_core::MediaLimits,
    workspace: &Path,
    images: &[(String, String)],
) -> AgentResult<Vec<String>> {
    if images.is_empty() {
        return Ok(Vec::new());
    }
    let caption_name = vision_fallback.caption_profile.trim();
    if caption_name.is_empty() {
        return Err(AgentError::Model(
            "[model.vision_fallback].caption_profile required when mode=caption".into(),
        ));
    }
    let caption_model = router
        .profile(caption_name)
        .cloned()
        .ok_or_else(|| AgentError::Model(format!("unknown caption profile `{caption_name}`")))?;
    if !caption_model.supports_vision {
        return Err(AgentError::Model(format!(
            "caption profile `{caption_name}` must have supports_vision=true"
        )));
    }

    let mut lines = Vec::with_capacity(images.len());
    for (path, mime) in images {
        // 同样走“超限先降采样”：caption 模型也要吞得下这张图。
        let img = resolve_image_file_fitted(workspace, path, mime, &limits)
            .map_err(|(_, detail)| AgentError::Model(format!("{path}: {detail}")))?;
        let part = materialize_resolved(&img);
        let messages = vec![
            ChatMessage::system(CAPTION_SYSTEM),
            ChatMessage::user_with_media("Describe this image.".to_string(), vec![part]),
        ];
        let mut cfg = caption_model.clone();
        if cfg.max_output_tokens == 0 {
            cfg.max_output_tokens = 512;
        }
        cfg.temperature = Some(0.0);
        let mut stream: ModelStream = model_client.chat_stream(&messages, &[], &cfg).await?;
        let mut caption = String::new();
        while let Some(chunk) = stream.next().await {
            match chunk? {
                ModelChunk::TextDelta(t) => caption.push_str(&t),
                ModelChunk::Done { .. } => break,
                _ => {}
            }
        }
        let caption = caption.trim();
        if !caption.is_empty() {
            // 落盘：压缩到 T2 档时这行文字就是原图的替代品。
            let _ = laji_media::update_caption_text(workspace, path, caption);
        }
        if caption.is_empty() {
            lines.push(format!("- `{path}`: image (caption unavailable)"));
        } else {
            lines.push(format!("- `{path}`: {caption}"));
        }
    }
    Ok(lines)
}

/// Caption 后清理 user_prompt 内嗅探到的图片路径 token。
pub fn strip_captioned_paths_from_prompt(
    workspace: &Path,
    user_prompt: &str,
    detect_paths_in_prompt: bool,
) -> String {
    if !detect_paths_in_prompt {
        return user_prompt.to_string();
    }
    let detected = detect_existing_image_paths(workspace, user_prompt);
    strip_detected_image_paths(user_prompt, &detected)
}

/// Caption 完成后降级 facade 的 fallback，避免 prompt 内残留路径再次触发 Caption 错误。
pub fn vision_fallback_after_caption(mode: VisionFallbackMode) -> VisionFallbackMode {
    if mode == VisionFallbackMode::Caption {
        VisionFallbackMode::PathOnly
    } else {
        mode
    }
}
