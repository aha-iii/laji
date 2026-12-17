//! Media Plane turn 级编排：事件发射与 tool outcome 合并进 messages。

use std::path::Path;

use laji_core::{
    AgentResult, ChatMessage, MediaBundle, MediaHint, MediaLimits, MediaSource, ModelConfig,
    ToolMediaOutcome, VisionFallbackMode,
};
use laji_media::{resolve_image_file_fitted, resolve_run_media, RunMediaInput};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{MediaAttached, MediaRejected};

use crate::events::RunEventWriter;

pub async fn emit_media_bundle_events(
    writer: &mut RunEventWriter,
    workspace: &Path,
    bundle: &MediaBundle,
    limits: &MediaLimits,
    source_label: &str,
) -> AgentResult<()> {
    for r in &bundle.rejections {
        writer
            .emit(Payload::MediaRejected(MediaRejected {
                path: r.path.clone(),
                reason: r.reason.as_str().to_string(),
            }))
            .await?;
    }
    for part in &bundle.inline_parts {
        let laji_core::ContentPart::Image {
            mime_type,
            source: laji_core::ImageSource::InlineBase64 { .. },
        } = part
        else {
            continue;
        };
        // inline_parts 不含 path；事件在 resolve 成功时由 attached_paths 侧车发出。
        let _ = (mime_type, source_label);
    }
    Ok(())
}

/// 对已知 workspace 路径发 `MediaAttached`（resolve 成功）或补 `MediaRejected`。
pub async fn emit_resolved_media_paths(
    writer: &mut RunEventWriter,
    workspace: &Path,
    items: &[(String, String, String)],
    limits: &MediaLimits,
) -> AgentResult<()> {
    for (path, mime, source) in items {
        match resolve_image_file_fitted(workspace, path, mime, limits) {
            Ok(img) => {
                // attach 时落元数据（尺寸/字节/sha）：压缩降级到 caption 档时，
                // 占位符才有「原图多大 + 画面里有什么」可写，而不是只剩一行路径。
                // 记录的是**实际送出**的字节（超限图是降采样后的版本），与事件里的 bytes 对齐。
                let _ = laji_media::record_attach_metadata(workspace, path, &img.bytes, &img.mime_type);
                writer
                    .emit(Payload::MediaAttached(MediaAttached {
                        path: path.clone(),
                        mime_type: img.mime_type.clone(),
                        source: source.clone(),
                        bytes: img.bytes.len() as u32,
                    }))
                    .await?;
            }
            Err((reason, detail)) => {
                writer
                    .emit(Payload::MediaRejected(MediaRejected {
                        path: path.clone(),
                        reason: format!("{}: {detail}", reason.as_str()),
                    }))
                    .await?;
            }
        }
    }
    Ok(())
}

pub async fn emit_media_rejections(
    writer: &mut RunEventWriter,
    bundle: &MediaBundle,
) -> AgentResult<()> {
    for r in &bundle.rejections {
        writer
            .emit(Payload::MediaRejected(MediaRejected {
                path: r.path.clone(),
                reason: r.reason.as_str().to_string(),
            }))
            .await?;
    }
    Ok(())
}

/// 将工具登记的 `ToolMediaOutcome` 合并为一条 user 消息（Vision parts）。
pub async fn merge_tool_media_into_messages(
    messages: &mut Vec<ChatMessage>,
    workspace: &Path,
    outcomes: &[ToolMediaOutcome],
    model: &ModelConfig,
    limits: &MediaLimits,
    vision_fallback: VisionFallbackMode,
    frames: &laji_media::FrameExtractConfig,
    writer: &mut RunEventWriter,
) -> AgentResult<()> {
    if outcomes.is_empty() {
        return Ok(());
    }
    let hints: Vec<MediaHint> = outcomes
        .iter()
        .map(|o| MediaHint {
            path: o.workspace_path.clone(),
            mime_type: o.mime_type.clone(),
            source: MediaSource::Tool,
        })
        .collect();
    let attach_meta: Vec<(String, String, String)> = outcomes
        .iter()
        .map(|o| {
            (
                o.workspace_path.clone(),
                o.mime_type.clone(),
                tool_source_label(o),
            )
        })
        .collect();
    emit_resolved_media_paths(writer, workspace, &attach_meta, limits).await?;
    let bundle = resolve_run_media(
        workspace,
        &RunMediaInput {
            media_hints: hints,
            ..Default::default()
        },
        model,
        limits,
        vision_fallback,
        frames,
    );
    for r in &bundle.rejections {
        if matches!(
            r.reason,
            laji_core::MediaRejectReason::OverBudget | laji_core::MediaRejectReason::OverBytes
        ) {
            writer
                .emit(Payload::MediaRejected(MediaRejected {
                    path: r.path.clone(),
                    reason: r.reason.as_str().to_string(),
                }))
                .await?;
        }
    }
    if !bundle.inline_parts.is_empty() {
        messages.push(ChatMessage::user_with_media(
            "(Images attached from tool results)",
            bundle.inline_parts,
        ));
    }
    Ok(())
}

fn tool_source_label(o: &ToolMediaOutcome) -> String {
    match o.source {
        laji_core::ToolMediaSource::ReadFile => "read_file".into(),
        laji_core::ToolMediaSource::BrowserCapture => "browser".into(),
        laji_core::ToolMediaSource::ComputerUseCapture => "computer_use".into(),
        laji_core::ToolMediaSource::GenerateImage => "generate_image".into(),
        laji_core::ToolMediaSource::GenerateVideo => "generate_video".into(),
    }
}
