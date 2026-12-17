//! Media Plane 领域类型：附件分类、resolve 结果、工具产出。
//!
//! IO 在 `laji-media`；本模块仅含可序列化的结构与枚举。

use serde::{Deserialize, Serialize};

use super::message::ContentPart;

/// 附件在 Media Plane 中的类别；决定 L2 文本注入还是 Vision/元数据通道。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    /// UTF-8 文本；走 `attachments` L2 注入。
    Text,
    /// `image/*`；走 Vision [`ContentPart::Image`].
    Image { mime_type: String },
    /// `video/*`；**不直接**进 `ContentPart`。media 层抽帧降解为 Image 后
    /// 走同一条 Vision 管道（见 `laji_media::video`）。
    Video { mime_type: String },
    /// zip/tar/tgz 等；L2 元数据 + 工具引导。
    Archive { format: ArchiveFormat },
    /// 其他二进制；L2 元数据 only。
    Binary,
    /// 目录；L2 列表（与现有 attachments 行为一致）。
    Directory,
}

/// 常见归档格式；用于元数据文案与 `extract_archive` 工具。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveFormat {
    Zip,
    Tar,
    TarGz,
    Tgz,
    Unknown,
}

/// 客户端 / CLI / 工具声明的媒体来源；写入事件与调试日志。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaSource {
    User,
    Paste,
    Cli,
    Tool,
    Browser,
    PromptPath,
}

impl Default for MediaSource {
    fn default() -> Self {
        Self::User
    }
}

impl MediaSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Paste => "paste",
            Self::Cli => "cli",
            Self::Tool => "tool",
            Self::Browser => "browser",
            Self::PromptPath => "prompt_path",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "paste" => Self::Paste,
            "cli" => Self::Cli,
            "tool" => Self::Tool,
            "browser" => Self::Browser,
            "prompt_path" | "prompt" => Self::PromptPath,
            _ => Self::User,
        }
    }
}

/// 单条媒体引用（wire / hints）；path 为 workspace 相对路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaHint {
    pub path: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub source: MediaSource,
}

/// `resolve_run_media` 的输出；供 context 与 runtime 消费。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MediaBundle {
    /// 进入最终 user 消息的 Vision parts（已预算裁剪）。
    pub inline_parts: Vec<ContentPart>,
    /// 仍走 L2 文本注入的路径（explicit_paths 子集）。
    pub text_paths: Vec<String>,
    /// 写入 dynamic envelope 的 Archive/Binary/reject 元数据行。
    pub metadata_lines: Vec<String>,
    /// 被拒绝的附件（发 `MediaRejected` 事件）。
    pub rejections: Vec<MediaRejection>,
}

/// 附件被拒绝的原因；对应 proto `MediaRejected.reason`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaRejectReason {
    NotFound,
    PathEscape,
    OverBudget,
    OverBytes,
    Binary,
    VisionUnsupported,
    UnsupportedFormat,
}

impl MediaRejectReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotFound => "not_found",
            Self::PathEscape => "path_escape",
            Self::OverBudget => "over_budget",
            Self::OverBytes => "over_bytes",
            Self::Binary => "binary",
            Self::VisionUnsupported => "vision_unsupported",
            Self::UnsupportedFormat => "unsupported_format",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaRejection {
    pub path: String,
    pub reason: MediaRejectReason,
    #[serde(default)]
    pub detail: String,
}

/// 工具执行后产出的 workspace 图片；Loop 合并进 pending turn media。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolMediaOutcome {
    pub workspace_path: String,
    pub mime_type: String,
    pub source: ToolMediaSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolMediaSource {
    ReadFile,
    BrowserCapture,
    ComputerUseCapture,
    GenerateImage,
    /// 视频工具产物：media 层会抽帧后以图片形式回流，模型不直接看到视频本身。
    GenerateVideo,
}

/// 非 Vision 模型遇到 Image parts 时的策略；来源 `[model.vision_fallback].mode`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VisionFallbackMode {
    /// 拒绝并返回可读错误（默认 fail-closed）。
    #[default]
    Reject,
    /// 调用 caption profile 生成 Text part（Cursor 式降级）。
    Caption,
    /// 仅 L2 元数据，提示切换 Vision 模型。
    PathOnly,
}

/// 已 resolve 的图片；发请求前由 `laji-media` 转为 [`ContentPart::Image`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedImage {
    pub path: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// Vision 附件字节/数量上限；来源 `[context.media]`，runtime 传入 decode/resolver。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaLimits {
    pub max_images: usize,
    pub max_bytes_per_image: usize,
    pub max_total_image_bytes: usize,
}

impl Default for MediaLimits {
    fn default() -> Self {
        Self {
            max_images: 8,
            max_bytes_per_image: 4 * 1024 * 1024,
            max_total_image_bytes: 12 * 1024 * 1024,
        }
    }
}
