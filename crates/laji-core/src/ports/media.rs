//! Media Plane Port：可选解码器扩展点（插件 P2 接线）。
//!
//! 内核分类（Text/Image/Archive/Binary）不可替换；插件仅补充 decode 路径。

use std::path::Path;

use async_trait::async_trait;

use crate::domain::media::MediaRejectReason;
use crate::domain::message::ContentPart;
use crate::error::AgentResult;
use crate::MediaLimits;

/// 插件或 builtin 媒体解码结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeOutcome {
    /// 直接作为 Vision / 文本 parts 注入模型。
    Parts(Vec<ContentPart>),
    /// 降级为 L2 文本摘要（如 OCR 插件）。
    TextSummary(String),
    /// 无法处理；保留 Binary/Archive 元数据路径。
    Unsupported,
}

/// 可选媒体解码器；v1 由 `laji-media` 注册 builtin，插件 manifest P2 扩展。
#[async_trait]
pub trait MediaDecoder: Send + Sync {
    /// 稳定 ID，如 `builtin:image`、`plugin:com.example.pdf`.
    fn id(&self) -> &str;

    /// 是否处理该 mime 或扩展名（不含点）。
    fn matches(&self, mime: Option<&str>, ext: &str) -> bool;

    /// 将 workspace 内文件转为可注入模型的内容。
    async fn decode(
        &self,
        workspace: &Path,
        rel_path: &str,
        limits: &MediaLimits,
    ) -> AgentResult<DecodeOutcome>;
}

/// 解码失败时的结构化错误（不暴露 IO 细节给 UI）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaDecodeError {
    pub path: String,
    pub reason: MediaRejectReason,
    pub detail: String,
}

impl MediaDecodeError {
    pub fn new(
        path: impl Into<String>,
        reason: MediaRejectReason,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            path: path.into(),
            reason,
            detail: detail.into(),
        }
    }
}
