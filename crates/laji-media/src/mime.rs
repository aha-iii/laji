//! 扩展名与 MIME 嗅探；Vision 分类入口。

/// provider 能直接接收的图片 mime（OpenAI / Anthropic / DeepSeek 的交集）。
///
/// 只有这四种能进 [`laji_core::ContentPart::Image`]。其余格式（svg、bmp、tiff…）
/// 网关一律回 400 `unsupported image`，而这条 400 会让整轮失败；图片又已落在
/// `run_messages` 里，下一轮连同历史一起重放，于是整个会话此后每轮都 400。
/// 所以格式判定必须发生在生成 Image part 之前。
pub const VISION_MIMES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

/// 可内联为 Vision 附件的扩展名。svg 不在其中——它是文本（XML 源码本身就对
/// 模型有用），按 Text 分类读出来，别冒充图片。
const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];

/// 可抽帧降解为 Vision 附件的视频扩展名。
const VIDEO_EXTS: &[&str] = &["mp4", "mov", "webm", "mkv", "avi", "m4v"];

/// provider 侧不会出现原生视频块，所以这里不是「可直发」白名单，
/// 而是「值得花代价抽帧」的格式清单。
pub const VIDEO_MIMES: &[&str] = &[
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "video/x-matroska",
    "video/x-msvideo",
];

pub fn is_image_extension(ext: &str) -> bool {
    let e = ext.trim_start_matches('.').to_ascii_lowercase();
    IMAGE_EXTS.contains(&e.as_str())
}

pub fn is_video_extension(ext: &str) -> bool {
    let e = ext.trim_start_matches('.').to_ascii_lowercase();
    VIDEO_EXTS.contains(&e.as_str())
}

/// 在 [`VIDEO_MIMES`] 内的视频；`video/*` 全量用 [`is_video_mime`]。
pub fn is_known_video_mime(mime: &str) -> bool {
    let m = mime.trim().to_ascii_lowercase();
    VIDEO_MIMES.contains(&m.as_str())
}

pub fn is_video_mime(mime: &str) -> bool {
    mime.trim().to_ascii_lowercase().starts_with("video/")
}

pub fn is_image_mime(mime: &str) -> bool {
    mime.trim().to_ascii_lowercase().starts_with("image/")
}

/// 该 mime 能否作为 Vision 附件发给 provider。
pub fn is_vision_mime(mime: &str) -> bool {
    let m = mime.trim().to_ascii_lowercase();
    VISION_MIMES.contains(&m.as_str())
}

pub fn mime_from_path(path: &str) -> Option<String> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(
        match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "svg" => "image/svg+xml",
            "mp4" | "m4v" => "video/mp4",
            "mov" => "video/quicktime",
            "webm" => "video/webm",
            "mkv" => "video/x-matroska",
            "avi" => "video/x-msvideo",
            _ => return None,
        }
        .to_string(),
    )
}

/// 按魔数判真实格式，只认 Vision 白名单内的四种。
///
/// 扩展名与客户端 `mime_hint` 都不可信：`logo.png` 可能是 svg，粘贴的
/// `image/svg+xml` 也可能被改写成 `image/png`。字节不会说谎。
pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// 矢量图 / XML 文本（svg 源码）。用于把拒绝原因说清楚，而不是笼统「未知格式」。
pub fn looks_like_svg(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(4096)];
    String::from_utf8_lossy(probe).contains("<svg")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn svg_is_not_an_inline_image_extension() {
        assert!(!is_image_extension("svg"));
        assert!(!is_image_extension("bmp"));
        assert!(is_image_extension("png"));
        assert_eq!(
            mime_from_path("a/logo.svg").as_deref(),
            Some("image/svg+xml")
        );
    }

    #[test]
    fn sniff_accepts_whitelisted_signatures_only() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0];
        assert_eq!(sniff_image_mime(&png), Some("image/png"));
        assert_eq!(
            sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_mime(b"GIF89a..."), Some("image/gif"));
        let webp = b"RIFF\x00\x00\x00\x00WEBPVP8 ";
        assert_eq!(sniff_image_mime(webp), Some("image/webp"));
        assert_eq!(
            sniff_image_mime(b"<svg xmlns=\"http://www.w3.org/2000/svg\">"),
            None
        );
        assert_eq!(sniff_image_mime(b"not an image"), None);
    }

    #[test]
    fn svg_source_is_recognised() {
        assert!(looks_like_svg(
            b"<?xml version=\"1.0\"?>\n<svg viewBox=\"0 0 1 1\"/>"
        ));
        assert!(!looks_like_svg(b"plain text"));
    }

    #[test]
    fn vision_mime_allowlist() {
        assert!(is_vision_mime("IMAGE/PNG"));
        assert!(!is_vision_mime("image/svg+xml"));
        assert!(!is_vision_mime("image/bmp"));
        assert!(is_image_mime("image/svg+xml"));
    }
}
