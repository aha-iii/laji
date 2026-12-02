//! 压缩前对 Image parts 做**分级降级**（spec §17，本文件是唯一实现）。
//!
//! 历史教训：早先只有一个动作 —— 远端图片整个删掉、换成一行
//! `[image stripped on compact]`。图片在历史里是 inline base64（没有 path），删掉之后
//! 语义永久蒸发：模型只能说「你贴的截图被压缩丢了，我看不到」。用户感知就是
//! 「怎么老压缩我的图片」。
//!
//! 现在的阶梯（越往后越省 token，但**任何一档都还能回滚**）：
//!
//! | 档 | 上下文里留什么 | 回滚方式 |
//! |----|----------------|----------|
//! | T0 | 原图（近端窗口内 / 被当前任务引用） | — |
//! | T1 | 降采样后的图（长边 ≤ `max_edge`，内容寻址落盘） | 原资产仍在 |
//! | T2 | caption + path 的文本行 | `read_file` 重看原图 |
//! | T3 | 只留 path 的文本行 | `read_file` 重看原图 |
//!
//! 关键不变量：**进入 T2/T3 之前必须先把图落成 workspace 资产**，否则那行 path 是
//! 指不到东西的假线索。

use std::path::Path;

use laji_core::{ChatMessage, ContentPart, ImageSource, Role};
use laji_media::caption_store::{self, ImageCaption};
use laji_media::{downsample_bytes, probe};

/// 降采样参数（T1）。
#[derive(Debug, Clone, Copy)]
pub struct DownsampleCfg {
    /// 长边上限；0 = 关闭 T1。
    pub max_edge: u32,
    pub jpeg_quality: u8,
}

impl Default for DownsampleCfg {
    fn default() -> Self {
        Self {
            max_edge: 0,
            jpeg_quality: 85,
        }
    }
}

/// 剥离/降级的输入。
pub struct StripOptions<'a> {
    pub workspace: Option<&'a Path>,
    /// 近端豁免轮次（该窗口内的图原样保留）。
    pub keep_recent_turns: usize,
    pub downsample: DownsampleCfg,
}

/// 一次降级的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StripReport {
    /// 完全移除（只剩文本占位）的图数。
    pub stripped: u32,
    /// 降采样后保留的图数。
    pub downsampled: u32,
    /// 已超出窗口但**保留原样**的图数（无 workspace 且无法落盘，宁可不省 token）。
    pub kept: u32,
    /// 落成 workspace 资产的张数。
    pub persisted: u32,
    /// 仍可回看的路径（原图或资产），升序去重；UI 用它做「重新贴回」。
    pub omitted_paths: Vec<String>,
}

impl StripReport {
    pub fn touched(&self) -> u32 {
        self.stripped + self.downsampled
    }

    fn note_path(&mut self, path: Option<&str>) {
        if let Some(p) = path {
            if !self.omitted_paths.iter().any(|x| x == p) {
                self.omitted_paths.push(p.to_string());
            }
        }
    }
}

/// 对远端图片做分级降级。
pub fn strip_image_parts(messages: &mut [ChatMessage], opts: &StripOptions<'_>) -> StripReport {
    let boundary = recent_window_start(messages, opts.keep_recent_turns);
    if boundary == 0 {
        return StripReport::default();
    }
    let recent_text = recent_text_blob(&messages[boundary..]);
    let mut report = StripReport::default();

    for m in messages[..boundary].iter_mut() {
        if m.parts.is_empty() {
            continue;
        }
        let mut stubs: Vec<String> = Vec::new();
        let mut replaced: Vec<ContentPart> = Vec::new();
        for part in std::mem::take(&mut m.parts) {
            let ContentPart::Image { mime_type, source } = &part else {
                replaced.push(part);
                continue;
            };
            let original = ImageFacts::from_part(mime_type, source, opts.workspace);
            // 当前任务还在引用这张图（路径出现在近端文本里）→ 只降到 T2，保住语义。
            let referenced = original
                .path
                .as_deref()
                .is_some_and(|p| recent_text.contains(p));

            if let Some(bytes) = original.bytes.as_deref() {
                if !referenced && opts.downsample.max_edge > 0 {
                    if let Some((ds_bytes, ds_mime)) =
                        try_downsample(bytes, mime_type, &opts.downsample)
                    {
                        let mut asset_rel = original.path.clone();
                        if opts.workspace.is_some() {
                            if let Some(rel) = persist_asset_and_caption(
                                opts.workspace,
                                &original,
                                &ds_bytes,
                                &ds_mime,
                            ) {
                                report.persisted += 1;
                                asset_rel = Some(rel);
                            }
                        }
                        report.note_path(asset_rel.as_deref());
                        // 刻意用 InlineBase64 而不是指向新资产路径：`laji-model` 目前
                        // 不带 `MaterializedImages`（`by_path` 恒空），WorkspacePath 的图
                        // 在发请求时会被静默丢掉。宁可在历史里多一份 base64，也不能让
                        // 「降采样后的图」在下一轮发不出去。改成 path 引用需要先把
                        // materialize 串进 adapter（见 spec §17 后续项）。
                        use base64::Engine;
                        replaced.push(ContentPart::Image {
                            mime_type: ds_mime,
                            source: ImageSource::InlineBase64 {
                                data: base64::engine::general_purpose::STANDARD.encode(&ds_bytes),
                            },
                        });
                        report.downsampled += 1;
                        continue;
                    }
                }
            }

            // T2/T3：必须有可回看的 path，否则宁可保留原图（无 workspace 时）。
            let path = match (&original.path, opts.workspace) {
                (Some(p), _) => Some(p.clone()),
                (None, Some(ws)) => {
                    let bytes = original.bytes.as_deref().unwrap_or_default();
                    match caption_store::persist_asset(ws, bytes, mime_type) {
                        Ok((rel, _sha)) => {
                            report.persisted += 1;
                            write_meta_caption(ws, &rel, &original, bytes, mime_type);
                            Some(rel)
                        }
                        Err(_) => None,
                    }
                }
                (None, None) => None,
            };
            let Some(path) = path else {
                // 既无路径又无 workspace：删了就再也回不来，只能留着。
                replaced.push(part.clone());
                report.kept += 1;
                continue;
            };

            let caption = opts
                .workspace
                .and_then(|ws| caption_store::read_caption(ws, &path))
                .map(|c| c.caption)
                .filter(|c| !c.trim().is_empty());
            stubs.push(stub_line(
                &path,
                mime_type,
                original.dims,
                caption.as_deref(),
            ));
            report.note_path(Some(&path));
            report.stripped += 1;
        }
        m.parts = replaced;
        if !stubs.is_empty() && m.role != Role::Tool {
            if !m.content.is_empty() {
                m.content.push('\n');
            }
            m.content.push_str(&stubs.join("\n"));
        }
    }
    report
}

fn try_downsample(bytes: &[u8], mime_type: &str, cfg: &DownsampleCfg) -> Option<(Vec<u8>, String)> {
    let (w, h) = probe::dims_from_bytes(bytes)?;
    if w.max(h) <= cfg.max_edge {
        return None;
    }
    let out = downsample_bytes(bytes, mime_type, cfg.max_edge, cfg.jpeg_quality).ok()?;
    out.resized.then_some((out.bytes, out.mime_type))
}

/// 落资产 + 写 caption 元数据（尺寸/字节数），供后续 T2 与 token 精算使用。
fn persist_asset_and_caption(
    workspace: Option<&Path>,
    original: &ImageFacts,
    bytes: &[u8],
    mime_type: &str,
) -> Option<String> {
    let ws = workspace?;
    let (rel, _) = caption_store::persist_asset(ws, bytes, mime_type).ok()?;
    write_meta_caption(ws, &rel, original, bytes, mime_type);
    Some(rel)
}

fn write_meta_caption(ws: &Path, rel: &str, original: &ImageFacts, bytes: &[u8], mime_type: &str) {
    let (w, h) = probe::dims_from_bytes(bytes).unwrap_or(original.dims.unwrap_or((0, 0)));
    let cap = ImageCaption {
        path: rel.to_string(),
        sha256: caption_store::sha256_hex(bytes),
        mime_type: mime_type.to_string(),
        width: w,
        height: h,
        bytes: bytes.len() as u64,
        caption: String::new(),
        created_at_ms: 0,
    };
    let _ = caption_store::write_caption(ws, &cap);
}

/// 一行机器可读、且**模型能照着做**的占位符。
fn stub_line(
    path: &str,
    mime_type: &str,
    dims: Option<(u32, u32)>,
    caption: Option<&str>,
) -> String {
    let size = dims.map(|(w, h)| format!(" · {w}x{h}")).unwrap_or_default();
    let short = caption.map(truncate_caption).unwrap_or_default();
    if short.is_empty() {
        format!(
            "[image omitted · `{path}` · {mime_type}{size} · re-view with builtin:read_file if details matter]"
        )
    } else {
        format!(
            "[image omitted · `{path}` · {mime_type}{size} · caption: 「{short}」 · re-view with builtin:read_file if details matter]"
        )
    }
}

fn truncate_caption(c: &str) -> String {
    let c = c.trim().replace('\n', " ");
    if c.chars().count() <= 240 {
        return c;
    }
    let mut out: String = c.chars().take(240).collect();
    out.push('…');
    out
}

/// 从 ContentPart 抽出降级所需的事实（路径 / 尺寸 / 字节）。
struct ImageFacts {
    path: Option<String>,
    dims: Option<(u32, u32)>,
    bytes: Option<Vec<u8>>,
}

impl ImageFacts {
    fn from_part(mime_type: &str, source: &ImageSource, workspace: Option<&Path>) -> Self {
        match source {
            ImageSource::InlineBase64 { data } => {
                use base64::Engine;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .ok()
                    .filter(|b| !b.is_empty());
                let dims = bytes
                    .as_deref()
                    .and_then(probe::dims_from_bytes)
                    .or_else(|| probe::dims_from_base64_prefix(data));
                Self {
                    path: None,
                    dims,
                    bytes,
                }
            }
            ImageSource::WorkspacePath { path } => {
                let abs =
                    workspace.map(|ws| ws.join(path.replace('/', std::path::MAIN_SEPARATOR_STR)));
                let bytes = abs.as_deref().and_then(|p| std::fs::read(p).ok());
                let dims = bytes.as_deref().and_then(probe::dims_from_bytes);
                let _ = mime_type;
                Self {
                    path: Some(path.replace('\\', "/")),
                    dims,
                    bytes,
                }
            }
        }
    }
}

/// 近端文本（用于判断某张图是否仍被当前任务引用）。
fn recent_text_blob(messages: &[ChatMessage]) -> String {
    let mut s = String::new();
    for m in messages {
        s.push_str(&m.content);
        s.push('\n');
    }
    s
}

/// 近端窗口起始下标：最近 `keep_recent_turns` 个 assistant 轮中的第一个。
///
/// 少于该轮次数时返回 `0`（整段历史都算近端，图片全部保留）；
/// `keep_recent_turns == 0` 时返回 `messages.len()`（不豁免，全部可降级）。
fn recent_window_start(messages: &[ChatMessage], keep_recent_turns: usize) -> usize {
    if keep_recent_turns == 0 {
        return messages.len();
    }
    let mut seen = 0usize;
    for (i, m) in messages.iter().enumerate().rev() {
        if m.role == Role::Assistant {
            seen += 1;
            if seen == keep_recent_turns {
                return i;
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace_image(path: &str) -> ContentPart {
        ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::WorkspacePath { path: path.into() },
        }
    }

    fn opts<'a>(ws: Option<&'a Path>, keep: usize) -> StripOptions<'a> {
        StripOptions {
            workspace: ws,
            keep_recent_turns: keep,
            downsample: DownsampleCfg::default(),
        }
    }

    #[test]
    fn keeps_images_within_recent_window() {
        let mut msgs = vec![
            ChatMessage::user_with_media("old", vec![workspace_image("old.png")]),
            ChatMessage::assistant("a1"),
            ChatMessage::user("q2"),
            ChatMessage::assistant("a2"),
            ChatMessage::user_with_media("new", vec![workspace_image("new.png")]),
        ];
        let r = strip_image_parts(&mut msgs, &opts(None, 2));
        assert_eq!(r.stripped, 1);
        assert!(msgs[0].parts.is_empty());
        assert_eq!(msgs[4].parts.len(), 1, "近端图不应被剥离");
    }

    #[test]
    fn keeps_all_images_when_fewer_turns_than_window() {
        let mut msgs = vec![ChatMessage::user_with_media(
            "only",
            vec![workspace_image("x.png")],
        )];
        assert_eq!(strip_image_parts(&mut msgs, &opts(None, 4)).stripped, 0);
        assert_eq!(msgs[0].parts.len(), 1);
    }

    #[test]
    fn stub_points_at_readable_path_not_dead_end() {
        let mut msgs = vec![
            ChatMessage::user_with_media("see", vec![workspace_image(".laji/paste/a.png")]),
            ChatMessage::assistant("ok"),
        ];
        assert_eq!(strip_image_parts(&mut msgs, &opts(None, 1)).stripped, 1);
        assert!(msgs[0].parts.is_empty());
        let c = &msgs[0].content;
        assert!(c.contains(".laji/paste/a.png"), "{c}");
        assert!(c.contains("builtin:read_file"), "必须告诉模型怎么回看：{c}");
        assert!(!c.contains("stripped on compact"), "旧文案是死胡同：{c}");
    }

    #[test]
    fn inline_image_is_persisted_before_being_stripped() {
        use base64::Engine;
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let png = {
            let img = image::RgbImage::from_fn(8, 8, |_, _| image::Rgb([10, 20, 30]));
            let mut out = Vec::new();
            image::DynamicImage::ImageRgb8(img)
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .unwrap();
            out
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let mut msgs = vec![
            ChatMessage::user_with_media(
                "see",
                vec![ContentPart::Image {
                    mime_type: "image/png".into(),
                    source: ImageSource::InlineBase64 { data: b64 },
                }],
            ),
            ChatMessage::assistant("ok"),
        ];
        let r = strip_image_parts(&mut msgs, &opts(Some(ws), 1));
        assert_eq!(r.stripped, 1);
        assert_eq!(r.persisted, 1, "inline 图必须先落资产");
        assert!(msgs[0].parts.is_empty());
        let assets = std::fs::read_dir(ws.join(".laji/media/assets")).unwrap();
        assert!(assets.count() >= 1);
        assert!(msgs[0].content.contains(".laji/media/assets/"));
    }

    #[test]
    fn keeps_inline_image_when_no_workspace_to_persist_into() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"not-a-real-png");
        let mut msgs = vec![
            ChatMessage::user_with_media(
                "see",
                vec![ContentPart::Image {
                    mime_type: "image/png".into(),
                    source: ImageSource::InlineBase64 { data: b64 },
                }],
            ),
            ChatMessage::assistant("ok"),
        ];
        let r = strip_image_parts(&mut msgs, &opts(None, 1));
        assert_eq!(r.stripped, 0);
        assert_eq!(r.kept, 1, "删了就回不来的图不许删");
        assert_eq!(msgs[0].parts.len(), 1);
    }

    #[test]
    fn downsamples_oversized_remote_image_instead_of_dropping() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let png = {
            let img = image::RgbImage::from_fn(1200, 600, |x, y| {
                image::Rgb([(x % 255) as u8, (y % 255) as u8, 80])
            });
            let mut out = Vec::new();
            image::DynamicImage::ImageRgb8(img)
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .unwrap();
            out
        };
        std::fs::write(ws.join("big.png"), &png).unwrap();
        let mut msgs = vec![
            ChatMessage::user_with_media("see", vec![workspace_image("big.png")]),
            ChatMessage::assistant("ok"),
        ];
        let mut o = opts(Some(ws), 1);
        o.downsample = DownsampleCfg {
            max_edge: 600,
            jpeg_quality: 85,
        };
        let r = strip_image_parts(&mut msgs, &o);
        assert_eq!(r.downsampled, 1, "大图应先降采样");
        assert_eq!(r.stripped, 0);
        let ContentPart::Image { source, .. } = &msgs[0].parts[0] else {
            panic!("应保留一张图");
        };
        assert!(matches!(source, ImageSource::InlineBase64 { .. }));
    }
}
