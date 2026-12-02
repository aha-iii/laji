//! 压缩时的图片降采样（T1 档）：长边缩到阈值内，格式尽量保持。
//!
//! 为什么先降采样再剥离：一张 1478×832 截图约 1.1–1.7K token，缩到长边 1024 后
//! 通常掉到 1/3，而截图里的布局、按钮、文字块位置仍然可读。**先缩后删**是业界
//! 常见的分级降级顺序——删掉是不可逆的信息损失，缩图不是。
//!
//! 格式选择：PNG 截图（UI 截图多为 PNG）继续用 PNG，避免 JPEG 在文字边缘产生
//! 振铃导致模型误读；只有 JPEG 源或无法保持透明时才转 JPEG。

use std::io::Cursor;

use crate::probe::dims_from_bytes;

pub struct DownsampleOutcome {
    pub bytes: Vec<u8>,
    /// 输出 mime（可能与输入不同：源格式无法保持时转 `image/jpeg`）。
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    /// 是否发生了缩放（false = 原图已在阈值内，原样返回）。
    pub resized: bool,
}

/// 长边缩到 `max_edge` 以内；已经是小图则原样返回。
pub fn downsample_bytes(
    bytes: &[u8],
    mime_type: &str,
    max_edge: u32,
    jpeg_quality: u8,
) -> Result<DownsampleOutcome, String> {
    let (w, h) = dims_from_bytes(bytes).ok_or_else(|| "unknown image header".to_string())?;
    let long = w.max(h);
    if max_edge == 0 || long <= max_edge {
        return Ok(DownsampleOutcome {
            bytes: bytes.to_vec(),
            mime_type: mime_type.to_string(),
            width: w,
            height: h,
            resized: false,
        });
    }
    let img = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
    let scale = max_edge as f64 / long as f64;
    let nw = ((w as f64 * scale).round() as u32).max(1);
    let nh = ((h as f64 * scale).round() as u32).max(1);
    // Triangle：缩图速度快、文字块边缘不会像 Nearest 那样锯齿。
    let resized = img.resize_exact(nw, nh, image::imageops::FilterType::Triangle);

    let keep_png =
        mime_type.eq_ignore_ascii_case("image/png") || mime_type.eq_ignore_ascii_case("image/gif");
    let mut out = Vec::new();
    let out_mime = if keep_png {
        let mut cursor = Cursor::new(&mut out);
        resized
            .write_to(&mut cursor, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        "image/png"
    } else {
        let rgb = resized.to_rgb8();
        let mut cursor = Cursor::new(&mut out);
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
            &mut cursor,
            jpeg_quality.clamp(40, 95),
        );
        rgb.write_with_encoder(encoder).map_err(|e| e.to_string())?;
        "image/jpeg"
    };
    Ok(DownsampleOutcome {
        bytes: out,
        mime_type: out_mime.to_string(),
        width: nw,
        height: nh,
        resized: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_fn(w, h, |x, y| {
            image::Rgb([(x % 255) as u8, (y % 255) as u8, 120])
        });
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn shrinks_long_edge_and_keeps_png() {
        let src = png(1200, 600);
        let out = downsample_bytes(&src, "image/png", 600, 85).unwrap();
        assert!(out.resized);
        assert_eq!(out.width, 600);
        assert_eq!(out.height, 300);
        assert_eq!(out.mime_type, "image/png");
        assert!(out.bytes.len() < src.len());
        assert_eq!(dims_from_bytes(&out.bytes), Some((600, 300)));
    }

    #[test]
    fn leaves_small_images_untouched() {
        let src = png(200, 100);
        let out = downsample_bytes(&src, "image/png", 1024, 85).unwrap();
        assert!(!out.resized);
        assert_eq!(out.bytes, src);
    }
}
