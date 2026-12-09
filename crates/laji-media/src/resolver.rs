//! workspace 内读图；字节上限校验。

use std::path::Path;

use laji_core::{resolve_read_path, AgentResult, MediaLimits, MediaRejectReason, ResolvedImage};

use crate::downsample::downsample_bytes;
use crate::mime::{looks_like_svg, sniff_image_mime, VISION_MIMES};
use crate::probe::dims_from_bytes;

/// attach 时超限图片的降级长边阶梯：从大往小试，取第一个进预算的结果。
///
/// 起点 1600 而不是 1024：压缩期的 T1 只关心 token，attach 时用户还指望看清截图里的
/// 小字，能 1600 装下就别缩到 1024。
const FIT_EDGES: [u32; 6] = [1600, 1280, 1024, 800, 640, 512];

/// 解码前的像素上限：维度巨大而文件很小的 PNG（炸弹）解码会吃掉数 GB 内存。
const MAX_DECODE_PIXELS: u64 = 40_000_000;

/// 只看文件头的字节数：PNG 的 IHDR、JPEG 的 SOF 都落在这个范围里。
const HEADER_PROBE_BYTES: usize = 512 * 1024;

/// 头部读不出尺寸时，允许全文件再探一次的体积上限。
const HEADER_FALLBACK_MAX_BYTES: usize = 64 * 1024 * 1024;

pub fn resolve_image_file(
    workspace: &Path,
    rel_path: &str,
    mime_type: &str,
    limits: &MediaLimits,
) -> Result<ResolvedImage, (MediaRejectReason, String)> {
    let path = resolve_read_path(workspace, rel_path)
        .map_err(|e| (MediaRejectReason::PathEscape, e.to_string()))?;
    if !path.is_file() {
        return Err((
            MediaRejectReason::NotFound,
            format!("{rel_path}: not a file"),
        ));
    }
    let meta =
        std::fs::metadata(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    let len = meta.len() as usize;
    if len > limits.max_bytes_per_image {
        return Err((
            MediaRejectReason::OverBytes,
            format!("{len} bytes > max {}", limits.max_bytes_per_image),
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    // 白名单外的格式（svg、bmp、伪装扩展名的文本…）绝不能落成 `ContentPart::Image`：
    // 一旦写进 `run_messages`，之后每一轮的请求都会带着它重放，网关永远回 400。
    let Some(sniffed) = sniff_image_mime(&bytes) else {
        let detected = if looks_like_svg(&bytes) {
            "svg (vector source; read the XML as text)"
        } else {
            "unknown bytes"
        };
        return Err((
            MediaRejectReason::UnsupportedFormat,
            format!(
                "{rel_path}: declared {mime_type}, detected {detected}; provider accepts {} only",
                VISION_MIMES.join("/")
            ),
        ));
    };
    Ok(ResolvedImage {
        path: rel_path.replace('\\', "/"),
        mime_type: sniffed.to_string(),
        bytes,
    })
}

/// [`resolve_image_file`] 的超限回退：先降采样重编码，压进预算就照常 attach，压不进才拒。
///
/// 顺序上先按原字节试一次，只有这样超 `max_bytes_per_image` 的才进入降采样；因此
/// 已在预算内的图行为和以前完全一致。场号截图重生编码（PNG 继续 PNG，避免 JPEG
/// 在文字边缘的振铃），就与 claude.ai / Codex 这类客户端的做法一致。
pub fn resolve_image_file_fitted(
    workspace: &Path,
    rel_path: &str,
    mime_type: &str,
    limits: &MediaLimits,
) -> Result<ResolvedImage, (MediaRejectReason, String)> {
    match resolve_image_file(workspace, rel_path, mime_type, limits) {
        Err((MediaRejectReason::OverBytes, _)) => fit_downsampled(workspace, rel_path, mime_type, limits),
        other => other,
    }
}

/// 读盘 → 逐级降采样，取第一个进预算的结果。
fn fit_downsampled(
    workspace: &Path,
    rel_path: &str,
    declared_mime: &str,
    limits: &MediaLimits,
) -> Result<ResolvedImage, (MediaRejectReason, String)> {
    let path = resolve_read_path(workspace, rel_path)
        .map_err(|e| (MediaRejectReason::PathEscape, e.to_string()))?;
    let meta =
        std::fs::metadata(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    let len = meta.len() as usize;
    // 先只读文件头：签名与尺寸都在开头，512 KiB 足够。反正只有压不下的才走到这里，
    // 而字节数本身不是解码代价的尺度（见下），不该拿它当门槛。
    let head = read_head(&path, len, HEADER_PROBE_BYTES)?;
    let Some(sniffed) = sniff_image_mime(&head) else {
        let detected = if looks_like_svg(&head) {
            "svg (vector source; read the XML as text)"
        } else {
            "unknown bytes"
        };
        return Err((
            MediaRejectReason::UnsupportedFormat,
            format!(
                "{rel_path}: declared {declared_mime}, detected {detected}; provider accepts {} only",
                VISION_MIMES.join("/")
            ),
        ));
    };
    // 解码内存由像素数决定，与文件字节无关：40 MB 的 4K 截图只要 ~100 MB 内存，值得压；
    // 而 300 KB 的 40000x40000 PNG 会直接吃掉几个 GB。所以字节能放就放，守像素。
    let dims = match dims_from_bytes(&head) {
        Some(d) => d,
        None => {
            // JPEG 的 SOF 可能排在 EXIF/内嵌缩略图之后，头部没读到就把整份读进来再试。
            // 但这个兜底不能无限大：认不出尺寸的巨型二进制大概不是图。
            if len > HEADER_FALLBACK_MAX_BYTES {
                return Err((
                    MediaRejectReason::OverBytes,
                    format!(
                        "{rel_path}: {len} bytes 且文件头里读不到图片尺寸（> {HEADER_FALLBACK_MAX_BYTES} bytes 不做全文件探测）"
                    ),
                ));
            }
            let bytes =
                std::fs::read(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
            match dims_from_bytes(&bytes) {
                Some(d) => d,
                None => {
                    return Err((
                        MediaRejectReason::UnsupportedFormat,
                        format!("{rel_path}: 图片头损坏或格式不支持尺寸探测"),
                    ))
                }
            }
        }
    };
    let (w, h) = dims;
    if w as u64 * h as u64 > MAX_DECODE_PIXELS {
        return Err((
            MediaRejectReason::OverBytes,
            format!(
                "{rel_path}: {w}x{h} 超过解码像素上限 {MAX_DECODE_PIXELS}（{} 字节，降采样不会变便宜）",
                len
            ),
        ));
    }
    let bytes = if len <= head.len() {
        head
    } else {
        std::fs::read(&path).map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?
    };
    let long = w.max(h);
    let cap = limits.max_bytes_per_image;
    let mut smallest = bytes.len();
    // 先保原格式（PNG 截图保住文字边缘），全阶梯都装不下才降级 JPEG。
    for target_mime in [sniffed, "image/jpeg"] {
        for edge in FIT_EDGES {
            if edge >= long {
                continue;
            }
            let Ok(out) = downsample_bytes(&bytes, target_mime, edge, 85) else {
                continue;
            };
            if !out.resized {
                continue;
            }
            smallest = out.bytes.len();
            if smallest <= cap {
                return Ok(ResolvedImage {
                    path: rel_path.replace('\\', "/"),
                    mime_type: out.mime_type,
                    bytes: out.bytes,
                });
            }
        }
    }
    Err((
        MediaRejectReason::OverBytes,
        format!(
            "{} bytes，降到长边 {} 仍 {smallest} bytes > max {cap}",
            bytes.len(),
            FIT_EDGES[FIT_EDGES.len() - 1]
        ),
    ))
}

/// 只读文件头 `cap` 字节（文件更短就整个读），用于签名与尺寸探测。
fn read_head(
    path: &Path,
    len: usize,
    cap: usize,
) -> Result<Vec<u8>, (MediaRejectReason, String)> {
    use std::io::Read;
    let want = len.min(cap);
    let mut buf = vec![0u8; want];
    let mut file = std::fs::File::open(path)
        .map_err(|e| (MediaRejectReason::NotFound, e.to_string()))?;
    let mut filled = 0;
    while filled < want {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err((MediaRejectReason::NotFound, e.to_string())),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

pub fn resolved_to_part(img: &ResolvedImage) -> laji_core::ContentPart {
    materialize_resolved(img)
}

/// 发 HTTP 前 materialize：WorkspacePath → InlineBase64。
pub fn materialize_resolved(img: &ResolvedImage) -> laji_core::ContentPart {
    use base64::Engine;
    laji_core::ContentPart::Image {
        mime_type: img.mime_type.clone(),
        source: laji_core::ImageSource::InlineBase64 {
            data: base64::engine::general_purpose::STANDARD.encode(&img.bytes),
        },
    }
}

pub fn read_all_for_materialize(
    workspace: &Path,
    part: &laji_core::ContentPart,
    limits: &MediaLimits,
) -> AgentResult<laji_core::ContentPart> {
    match part {
        laji_core::ContentPart::Image {
            mime_type: _,
            source: laji_core::ImageSource::InlineBase64 { .. },
        } => Ok(part.clone()),
        laji_core::ContentPart::Image {
            mime_type,
            source: laji_core::ImageSource::WorkspacePath { path },
        } => {
            let img =
                resolve_image_file_fitted(workspace, path, mime_type, limits).map_err(|(r, d)| {
                    laji_core::AgentError::Other(format!("media {path}: {} ({d})", r.as_str()))
                })?;
            Ok(materialize_resolved(&img))
        }
        other => Ok(other.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// 噪声图：PNG 几乎压不动，才能稳定造出“超预算”的样本。
    fn noisy_png(w: u32, h: u32) -> Vec<u8> {
        let mut seed: u32 = 0x1234_5678;
        let img = image::RgbImage::from_fn(w, h, |_, _| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let b = (seed >> 16) as u8;
            image::Rgb([b, b.wrapping_mul(3), b.wrapping_add(97)])
        });
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    fn write(ws: &Path, rel: &str, bytes: &[u8]) {
        let abs = ws.join(rel);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(abs, bytes).unwrap();
    }

    fn limits(max_bytes: usize) -> MediaLimits {
        MediaLimits {
            max_bytes_per_image: max_bytes,
            ..MediaLimits::default()
        }
    }

    #[test]
    fn oversized_image_is_downsampled_into_budget() {
        let dir = tempfile::tempdir().unwrap();
        let src = noisy_png(2000, 1400);
        write(dir.path(), "shot.png", &src);
        let cap = 300 * 1024;
        assert!(src.len() > cap, "样本必须超预算，实际 {} bytes", src.len());

        let img = resolve_image_file_fitted(dir.path(), "shot.png", "image/png", &limits(cap))
            .expect("超限图应该降采样而不是拒掉");
        assert!(img.bytes.len() <= cap, "压后 {} bytes 仍超 {cap}", img.bytes.len());
        let (w, h) = dims_from_bytes(&img.bytes).unwrap();
        assert!(w.max(h) < 2000, "长边应该真的缩了，实际 {w}x{h}");
    }

    #[test]
    fn png_is_kept_when_a_png_pass_already_fits() {
        let dir = tempfile::tempdir().unwrap();
        let src = noisy_png(1200, 900);
        write(dir.path(), "shot.png", &src);
        let cap = 2 << 20;
        assert!(src.len() > 1, "样本非空");

        let img = resolve_image_file_fitted(dir.path(), "shot.png", "image/png", &limits(cap))
            .expect("降一档长边就应装进 2 MiB");
        assert!(img.bytes.len() <= cap);
        assert_eq!(img.mime_type, "image/png", "PNG 能装下就不转 JPEG");
    }

    #[test]
    fn image_within_budget_is_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let src = noisy_png(64, 48);
        write(dir.path(), "small.png", &src);

        let img = resolve_image_file_fitted(dir.path(), "small.png", "image/png", &limits(4 << 20))
            .unwrap();
        assert_eq!(img.bytes, src, "已进预算的图不该被重编码");
        assert_eq!(img.mime_type, "image/png");
    }

    #[test]
    fn still_rejects_when_even_the_smallest_edge_overflows() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "shot.png", &noisy_png(1200, 900));

        let err = resolve_image_file_fitted(dir.path(), "shot.png", "image/png", &limits(1024))
            .expect_err("任何长边都压不进 1 KiB，应该拒");
        assert_eq!(err.0, MediaRejectReason::OverBytes);
        assert!(err.1.contains("仍"), "detail 要带了降级后的字节数：{}", err.1);
    }

    #[test]
    fn oversized_non_image_is_still_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        let junk = vec![7u8; 900 * 1024];
        write(dir.path(), "blob.png", &junk);

        let err = resolve_image_file_fitted(dir.path(), "blob.png", "image/png", &limits(1024))
            .expect_err("字节不支持降采样，应该保持 UnsupportedFormat");
        assert_eq!(err.0, MediaRejectReason::UnsupportedFormat);
    }
}
