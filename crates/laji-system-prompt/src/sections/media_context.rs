//! 上下文里被压缩掉的图片：告诉模型「标记 = 可回看」，不是「看不见」。
//!
//! 存在理由（2026-10-20 实测）：压缩会把远端图片降级成一行占位符。旧文案是
//! `[image stripped on compact]`，读起来像"永久消失"，模型于是对用户说
//! 「你贴的截图在上下文压缩时被丢弃了，我这边看不到」——而文件其实还在 workspace 里，
//! `builtin:read_file` 完全读得动。这是一个**被错误措辞诱导出来的假失败**。
//!
//! 命名不用 "images" 而用 "media"：将来视频/PDF 页图也走同一条降级通道。

pub const MEDIA_CONTEXT: &str = r#"# Media omitted from context
- Older turns may contain a marker such as `[image omitted · `.laji/media/assets/ab12.png` · image/png · 1478x832 · re-view with builtin:read_file if details matter]`. The image was compacted out of the context window to save tokens; the file still exists in the workspace.
- When such a marker matters to the current question, call `builtin:read_file` on that path before answering. The path is real and readable.
- Never tell the user you cannot see an image that has a path in the transcript, and never describe the omission as data loss. Say you are re-opening it, then read it.
- A caption inside the marker is a lossy summary of the original. Trust it for "what was on screen"; re-read the file when exact text, colours, coordinates, or layout matter.
"#;
