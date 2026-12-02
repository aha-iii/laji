//! 图片的「文字孪生」：caption + 尺寸 + 内容哈希落盘。
//!
//! 为什么需要：压缩时剥离 Image part 之后，历史里只剩一行 path。模型读不到图，
//! 用户也看不懂为什么图没了。业界做法（Cursor / Claude Code）是**摄入时**就把图片
//! 变成可持久化的资产：
//!
//! - 内容寻址：`sha256` 命名，同一张图重复贴不重复存；
//! - 元数据：mime / 宽高 / 字节数 —— 让压缩判据能按真实尺寸估 token；
//! - caption：一段文字描述，压缩后取代原图（T2 档），语义不蒸发。
//!
//! 落盘位置 `.laji/media/`（与 `.laji/paste/` 同级，gitignored）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 一张图片的持久化元数据。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImageCaption {
    /// workspace 相对路径（`/` 分隔）。
    pub path: String,
    /// 文件内容 sha256（小写 hex）；内容寻址去重用。
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub bytes: u64,
    /// 一段自然语言描述；空表示只落了元数据、还没 caption。
    #[serde(default)]
    pub caption: String,
    /// 生成时间（unix ms）。
    #[serde(default)]
    pub created_at_ms: u64,
}

/// `.../workspace/.laji/media/` —— 资产与 caption 索引目录。
pub fn media_dir(workspace: &Path) -> PathBuf {
    workspace.join(".laji").join("media")
}

/// caption 索引文件名：按**路径**哈希，便于压缩时用路径 O(1) 反查。
pub fn caption_path(workspace: &Path, rel_path: &str) -> PathBuf {
    let key = sha256_hex(rel_path.replace('\\', "/").as_bytes());
    media_dir(workspace).join(format!("{}.caption.json", &key[..16]))
}

pub fn read_caption(workspace: &Path, rel_path: &str) -> Option<ImageCaption> {
    let p = caption_path(workspace, rel_path);
    let raw = std::fs::read(p).ok()?;
    serde_json::from_slice(&raw).ok()
}

pub fn write_caption(workspace: &Path, cap: &ImageCaption) -> std::io::Result<PathBuf> {
    let dir = media_dir(workspace);
    std::fs::create_dir_all(&dir)?;
    let target = caption_path(workspace, &cap.path);
    let body = serde_json::to_vec_pretty(cap).unwrap_or_else(|_| b"{}".to_vec());
    // 先写临时文件再 rename：压缩可能并发读同一个索引。
    let tmp = target.with_extension("json.tmp");
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &target)?;
    Ok(target)
}

/// 只更新 caption 正文（其余字段保留）；索引不存在时返回 `None`。
pub fn update_caption_text(
    workspace: &Path,
    rel_path: &str,
    caption: &str,
) -> Option<ImageCaption> {
    let mut cap = read_caption(workspace, rel_path)?;
    if cap.caption == caption {
        return Some(cap);
    }
    cap.caption = caption.to_string();
    cap.created_at_ms = now_ms();
    let _ = write_caption(workspace, &cap);
    Some(cap)
}

/// attach 时落元数据（尺寸 / 字节 / sha），已存在的 caption 正文保留。
///
/// 这是 T2 档的数据来源：压缩到 caption 级时，`宽度x高度` 与描述能一起进占位符，
/// 模型据此知道「原图多大、画面里有什么」，而不是只剩一行冷冰冰的路径。
pub fn record_attach_metadata(
    workspace: &Path,
    rel_path: &str,
    bytes: &[u8],
    mime_type: &str,
) -> Option<ImageCaption> {
    let mut cap = read_caption(workspace, rel_path).unwrap_or_default();
    let (w, h) = crate::probe::dims_from_bytes(bytes).unwrap_or((0, 0));
    cap.path = rel_path.replace('\\', "/");
    cap.sha256 = sha256_hex(bytes);
    cap.mime_type = mime_type.to_string();
    cap.width = w;
    cap.height = h;
    cap.bytes = bytes.len() as u64;
    cap.created_at_ms = now_ms();
    write_caption(workspace, &cap).ok()?;
    Some(cap)
}

/// 把一张 inline 图落成内容寻址资产，返回 workspace 相对路径。
///
/// 压缩时遇到无 path 的 inline 图（工具截图等）必须先走这里，否则剥离就等于让
/// 语义永久蒸发——正是「截图被丢弃」的病根。
pub fn persist_asset(
    workspace: &Path,
    bytes: &[u8],
    mime_type: &str,
) -> std::io::Result<(String, String)> {
    let sha = sha256_hex(bytes);
    let rel = format!(
        ".laji/media/assets/{}.{}",
        &sha[..16],
        ext_for_mime(mime_type)
    );
    let abs = workspace.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    if !abs.exists() {
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&abs, bytes)?;
    }
    Ok((rel, sha))
}

pub fn ext_for_mime(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        _ => "png",
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_caption_by_path() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let cap = ImageCaption {
            path: ".laji/paste/shot.png".into(),
            sha256: sha256_hex(b"abc"),
            mime_type: "image/png".into(),
            width: 1478,
            height: 832,
            bytes: 3,
            caption: "一张 IDE 截图，左侧是文件树".into(),
            created_at_ms: 1,
        };
        write_caption(ws, &cap).unwrap();
        let back = read_caption(ws, ".laji/paste/shot.png").unwrap();
        assert_eq!(back, cap);
        assert!(read_caption(ws, ".laji/paste/other.png").is_none());
    }

    #[test]
    fn persists_inline_asset_content_addressed() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let (rel, sha) = persist_asset(ws, b"png-bytes", "image/png").unwrap();
        assert!(rel.starts_with(".laji/media/assets/"));
        assert!(rel.ends_with(".png"));
        assert_eq!(sha.len(), 64);
        let again = persist_asset(ws, b"png-bytes", "image/png").unwrap();
        assert_eq!(again.0, rel, "同一内容应命中同一资产");
        assert!(ws
            .join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
            .exists());
    }
}
