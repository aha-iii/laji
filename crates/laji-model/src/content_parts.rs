//! `ChatMessage` multimodal parts → OpenAI / Anthropic JSON。

use laji_core::{ChatMessage, ContentPart, ImageSource, Role};
use serde_json::{json, Value};

/// 发 HTTP 前收集的 path → base64 data URL 片段。
#[derive(Debug, Clone, Default)]
pub struct MaterializedImages {
    pub by_path: std::collections::HashMap<String, (String, String)>,
}

impl MaterializedImages {
    pub fn insert(&mut self, path: &str, mime: &str, data_base64: String) {
        self.by_path
            .insert(path.replace('\\', "/"), (mime.to_string(), data_base64));
    }
}

pub fn openai_message_content(msg: &ChatMessage, mat: &MaterializedImages) -> Value {
    if msg.role == Role::Tool || msg.role == Role::Assistant {
        if !msg.content.is_empty() && !msg.has_images() {
            return json!(msg.content);
        }
    }
    let parts = msg.provider_parts();
    if parts.len() == 1 {
        if let ContentPart::Text { text } = &parts[0] {
            return json!(text);
        }
    }
    json!(parts
        .iter()
        .filter_map(|p| openai_part(p, mat))
        .collect::<Vec<_>>())
}

fn openai_part(part: &ContentPart, mat: &MaterializedImages) -> Option<Value> {
    match part {
        ContentPart::Text { text } => Some(json!({
            "type": "text",
            "text": text,
        })),
        ContentPart::Image { mime_type, source } => {
            let url = image_data_url(mime_type, source, mat)?;
            Some(json!({
                "type": "image_url",
                "image_url": { "url": url },
            }))
        }
    }
}

pub fn anthropic_message_content(msg: &ChatMessage, mat: &MaterializedImages) -> Value {
    let parts = msg.provider_parts();
    if parts.len() == 1 {
        if let ContentPart::Text { text } = &parts[0] {
            return json!(text);
        }
    }
    json!(parts
        .iter()
        .filter_map(|p| anthropic_part(p, mat))
        .collect::<Vec<_>>())
}

fn anthropic_part(part: &ContentPart, mat: &MaterializedImages) -> Option<Value> {
    match part {
        ContentPart::Text { text } => Some(json!({
            "type": "text",
            "text": text,
        })),
        ContentPart::Image { mime_type, source } => {
            let data = image_base64(mime_type, source, mat)?;
            Some(json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": mime_type,
                    "data": data,
                }
            }))
        }
    }
}

fn image_data_url(mime: &str, source: &ImageSource, mat: &MaterializedImages) -> Option<String> {
    Some(format!(
        "data:{};base64,{}",
        mime,
        image_base64(mime, source, mat)?
    ))
}

fn image_base64(_mime: &str, source: &ImageSource, mat: &MaterializedImages) -> Option<String> {
    match source {
        ImageSource::InlineBase64 { data } => Some(data.clone()),
        ImageSource::WorkspacePath { path } => mat
            .by_path
            .get(&path.replace('\\', "/"))
            .map(|(_, d)| d.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ImageSource;

    #[test]
    fn openai_single_text_stays_string() {
        let m = ChatMessage::user("hi");
        assert_eq!(
            openai_message_content(&m, &MaterializedImages::default()),
            json!("hi")
        );
    }

    #[test]
    fn openai_multimodal_array() {
        let m = ChatMessage::user_with_media(
            "look",
            vec![ContentPart::Image {
                mime_type: "image/png".into(),
                source: ImageSource::InlineBase64 { data: "abc".into() },
            }],
        );
        let v = openai_message_content(&m, &MaterializedImages::default());
        assert!(v.is_array());
    }
}
