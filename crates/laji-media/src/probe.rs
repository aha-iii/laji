//! 图片头部探测与 vision token 估算（无 IO、无解码依赖）。
//!
//! 存在的理由：压缩判据 `laji_context::estimate_messages_tokens` 此前**完全不计**
//! Image parts —— 图片在预算里等于 0 token。于是「图多文本少」的会话永远不触发压缩，
//! 直到网关报 overflow 才 `force_overflow` 把远端图一刀切，用户看到的就是「我的截图
//! 被压缩丢了」。这里把图片的真实代价补进预算：只嗅头部（PNG IHDR / JPEG SOF /
//! GIF / WebP），不解码整图。
//!
//! 口径取两家上界（OpenAI tile 计费 vs Claude 面积计费）的较大者：宁可早压一点，
//! 也不要等网关 400 再把远端图全删。

use laji_core::{ContentPart, ImageSource};

/// 拿不到尺寸时的兜底：典型 1440×900 桌面截图量级。
pub const FALLBACK_IMAGE_TOKENS: u32 = 1_100;

/// 从图片字节嗅探 `(width, height)`；只读头部，不需要整图。
pub fn dims_from_bytes(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        // PNG: 8B signature + 4B len + "IHDR" + width(4) + height(4)
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return non_zero(w, h);
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
        let h = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
        return non_zero(w, h);
    }
    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        // VP8X: 4B flags + 3B canvas width-1 + 3B canvas height-1
        if &bytes[12..16] == b"VP8X" {
            let w = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]) + 1;
            let h = u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]) + 1;
            return non_zero(w, h);
        }
        // VP8 (lossy): 3B frame tag + 3B start code + 2B w + 2B h
        if &bytes[12..16] == b"VP8 " && bytes.len() >= 30 {
            let w = u16::from_le_bytes([bytes[26], bytes[27]]) as u32 & 0x3FFF;
            let h = u16::from_le_bytes([bytes[28], bytes[29]]) as u32 & 0x3FFF;
            return non_zero(w, h);
        }
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return dims_from_jpeg(bytes);
    }
    None
}

fn non_zero(w: u32, h: u32) -> Option<(u32, u32)> {
    (w > 0 && h > 0 && w < 100_000 && h < 100_000).then_some((w, h))
}

/// JPEG 段扫描：找到 SOFn（C0–CF，排除 C4/C8/CC）里的高/宽。
fn dims_from_jpeg(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = bytes[i + 1];
        // 无长度的独立标记
        if marker == 0xD8 || marker == 0xD9 || (0xD0..=0xD7).contains(&marker) || marker == 0xFF {
            i += 2;
            continue;
        }
        let seg_len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
        let is_sof = matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF);
        if is_sof && i + 9 <= bytes.len() {
            let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
            return non_zero(w, h);
        }
        if seg_len < 2 {
            return None;
        }
        i += 2 + seg_len;
    }
    None
}

/// 从 base64 前缀嗅探尺寸：只解前 1024 个字符（≈768 字节），够覆盖 PNG IHDR 与
/// 绝大多数 JPEG 的 SOF 段。
pub fn dims_from_base64_prefix(data: &str) -> Option<(u32, u32)> {
    use base64::Engine;
    let take = data.len().min(1024);
    let take = take - take % 4;
    let prefix = &data[..take];
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(prefix)
        .ok()?;
    dims_from_bytes(&bytes)
}

/// 单张图的 vision token 估算：取 OpenAI tile 口径与 Claude 面积口径的较大者。
pub fn estimate_vision_tokens(w: u32, h: u32) -> u32 {
    let (w, h) = (w.max(1) as u64, h.max(1) as u64);
    // OpenAI: 长边超 2048 先等比缩放，再按 512 tile 计费
    let (ow, oh) = scale_to_long_edge(w, h, 2048);
    let tiles = ow.div_ceil(512) * oh.div_ceil(512);
    let openai = 85 + 170 * tiles.min(64);
    // Claude: 长边超 1568 先缩放，约 750 像素/token
    let (aw, ah) = scale_to_long_edge(w, h, 1568);
    let anthropic = (aw * ah / 750).max(85);
    openai.max(anthropic).min(6_000) as u32
}

fn scale_to_long_edge(w: u64, h: u64, edge: u64) -> (u64, u64) {
    let long = w.max(h);
    if long <= edge {
        return (w, h);
    }
    let nw = (w * edge + long - 1) / long;
    let nh = (h * edge + long - 1) / long;
    (nw.max(1), nh.max(1))
}

/// 无法嗅探尺寸时按编码后字节量分桶（区间取自常见截图/照片的实测分布）。
pub fn tokens_from_encoded_len(encoded_len: usize) -> u32 {
    match encoded_len {
        0..=50_000 => 400,
        50_001..=200_000 => 800,
        200_001..=600_000 => 1_400,
        _ => 2_200,
    }
}

/// 一个 Image part 的 token 估算。
///
/// - inline：base64 前缀能嗅出尺寸就精算，否则按字节分桶；
/// - workspace 路径：本函数**不碰磁盘**（压缩判据在热路径上），固定按
///   [`FALLBACK_IMAGE_TOKENS`] 估；真实尺寸由 `media::caption_store` 在 attach 时
///   落盘，后续版本可据此精算。
pub fn tokens_for_image(mime_type: &str, source: &ImageSource) -> u32 {
    match source {
        ImageSource::InlineBase64 { data } => {
            if data.is_empty() {
                return 0;
            }
            match dims_from_base64_prefix(data) {
                Some((w, h)) => estimate_vision_tokens(w, h),
                None => tokens_from_encoded_len(data.len() * 3 / 4),
            }
        }
        ImageSource::WorkspacePath { .. } => {
            let _ = mime_type;
            FALLBACK_IMAGE_TOKENS
        }
    }
}

/// 消息里所有 Image part 的 token 合计；供 meter / breakdown 复用。
pub fn image_tokens_in(parts: &[ContentPart]) -> u32 {
    parts
        .iter()
        .map(|p| match p {
            ContentPart::Image { mime_type, source } => tokens_for_image(mime_type, source),
            ContentPart::Text { .. } => 0,
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_header(w: u32, h: u32) -> Vec<u8> {
        let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        v.extend_from_slice(&13u32.to_be_bytes());
        v.extend_from_slice(b"IHDR");
        v.extend_from_slice(&w.to_be_bytes());
        v.extend_from_slice(&h.to_be_bytes());
        v.extend_from_slice(&[8, 6, 0, 0, 0]);
        v
    }

    #[test]
    fn sniffs_png_dimensions() {
        assert_eq!(dims_from_bytes(&png_header(1478, 832)), Some((1478, 832)));
    }

    #[test]
    fn sniffs_jpeg_sof() {
        let mut v = vec![0xFF, 0xD8];
        v.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00]); // APP0
        v.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]); // SOF0
        v.extend_from_slice(&900u16.to_be_bytes());
        v.extend_from_slice(&1440u16.to_be_bytes());
        v.extend_from_slice(&[0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(dims_from_bytes(&v), Some((1440, 900)));
    }

    #[test]
    fn tokens_grow_with_area() {
        let small = estimate_vision_tokens(512, 512);
        let screenshot = estimate_vision_tokens(1440, 900);
        let huge = estimate_vision_tokens(3000, 2000);
        assert!(small < screenshot, "{small} < {screenshot}");
        assert!(screenshot < huge, "{screenshot} < {huge}");
        assert!(
            screenshot >= 1_000,
            "截图量级应≥1000 token，实际 {screenshot}"
        );
    }

    #[test]
    fn inline_png_counts_real_dims_not_zero() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_header(1478, 832));
        let n = tokens_for_image("image/png", &ImageSource::InlineBase64 { data: b64 });
        assert_eq!(n, estimate_vision_tokens(1478, 832));
        assert!(n > 0);
    }

    #[test]
    fn workspace_path_uses_fallback() {
        let n = tokens_for_image(
            "image/png",
            &ImageSource::WorkspacePath {
                path: ".laji/paste/a.png".into(),
            },
        );
        assert_eq!(n, FALLBACK_IMAGE_TOKENS);
    }
}
