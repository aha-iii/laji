//! 发送前的 Vision 兜底：历史里不合法的 Image part 不能重放。
//!
//! 旧版本把 svg 当图片存进了 `run_messages`，而 `run_messages` 会在每一轮
//! `build_initial_messages` 里原样回到请求体中，于是网关每次都对同一个
//! `image/svg+xml` 回 400，整个会话从此永久失败（见 run
//! `70f81fd4-43d7-47e1-9b77-940ae04a9657`）。
//!
//! [`crate::resolve_image_file`] 的白名单只挡住**新**附件；已经落库的坏 part
//! 必须在这里降级成一行文本，历史才重新可用。

use laji_core::{ChatMessage, ContentPart, ImageSource};

use crate::mime::{is_vision_mime, VISION_MIMES};

/// 把每个消息里 mime 不在白名单内的 Image part 换成一行说明；返回替换数量。
pub fn sanitize_history_images(messages: &mut [ChatMessage]) -> usize {
    let mut replaced = 0usize;
    for m in messages.iter_mut() {
        if m.parts.is_empty() {
            continue;
        }
        let mut kept = Vec::with_capacity(m.parts.len());
        let mut stubs = Vec::new();
        for part in std::mem::take(&mut m.parts) {
            match &part {
                ContentPart::Image { mime_type, source } if !is_vision_mime(mime_type) => {
                    stubs.push(stub_line(mime_type, source));
                    replaced += 1;
                }
                _ => kept.push(part),
            }
        }
        m.parts = kept;
        if !stubs.is_empty() {
            if !m.content.is_empty() {
                m.content.push('\n');
            }
            m.content.push_str(&stubs.join("\n"));
        }
    }
    replaced
}

fn stub_line(mime_type: &str, source: &ImageSource) -> String {
    let where_ = match source {
        ImageSource::WorkspacePath { path } => format!(" · `{path}`"),
        ImageSource::InlineBase64 { .. } => String::new(),
    };
    format!(
        "[image dropped · {mime_type}{where_} · not a provider-supported format ({}); \
         mention the file path and it will be read as text]",
        VISION_MIMES.join("/")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svg_part() -> ContentPart {
        ContentPart::Image {
            mime_type: "image/svg+xml".into(),
            source: ImageSource::InlineBase64 {
                data: "PHN2Zy8+".into(),
            },
        }
    }

    #[test]
    fn drops_svg_and_keeps_png() {
        let mut msg = ChatMessage::user_with_media(
            "here",
            vec![
                svg_part(),
                ContentPart::Image {
                    mime_type: "image/png".into(),
                    source: ImageSource::InlineBase64 {
                        data: "iVBORw0KGgo=".into(),
                    },
                },
            ],
        );
        let mut messages = vec![msg.clone()];
        assert_eq!(sanitize_history_images(&mut messages), 1);
        assert_eq!(messages[0].parts.len(), 1);
        assert!(messages[0].content.contains("image/svg+xml"));

        // 再跑一遍必须幂等：没有非法 part 就不会再改内容。
        msg = messages[0].clone();
        let mut again = vec![msg];
        assert_eq!(sanitize_history_images(&mut again), 0);
        assert_eq!(again[0].content, messages[0].content);
    }
}
