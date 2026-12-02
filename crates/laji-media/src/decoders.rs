//! Builtin [`MediaDecoder`] 注册表；插件 P2 扩展。

use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{DecodeOutcome, MediaDecoder, MediaLimits};

pub struct MediaDecoderRegistry {
    decoders: Vec<Arc<dyn MediaDecoder>>,
}

impl Default for MediaDecoderRegistry {
    fn default() -> Self {
        Self::with_builtins()
    }
}

impl MediaDecoderRegistry {
    pub fn with_builtins() -> Self {
        Self {
            decoders: vec![
                Arc::new(BuiltinImageDecoder),
                Arc::new(BuiltinArchiveMetaDecoder),
            ],
        }
    }

    pub fn register(&mut self, decoder: Arc<dyn MediaDecoder>) {
        self.decoders.push(decoder);
    }
}

struct BuiltinImageDecoder;

#[async_trait]
impl MediaDecoder for BuiltinImageDecoder {
    fn id(&self) -> &str {
        "builtin:image"
    }

    fn matches(&self, mime: Option<&str>, ext: &str) -> bool {
        crate::mime::is_image_mime(mime.unwrap_or("")) || crate::mime::is_image_extension(ext)
    }

    async fn decode(
        &self,
        _workspace: &std::path::Path,
        _rel_path: &str,
        _limits: &MediaLimits,
    ) -> laji_core::AgentResult<DecodeOutcome> {
        Ok(DecodeOutcome::Unsupported)
    }
}

struct BuiltinArchiveMetaDecoder;

#[async_trait]
impl MediaDecoder for BuiltinArchiveMetaDecoder {
    fn id(&self) -> &str {
        "builtin:archive_meta"
    }

    fn matches(&self, _mime: Option<&str>, ext: &str) -> bool {
        crate::archive::classify_archive_format(ext).is_some()
    }

    async fn decode(
        &self,
        _workspace: &std::path::Path,
        _rel_path: &str,
        _limits: &MediaLimits,
    ) -> laji_core::AgentResult<DecodeOutcome> {
        Ok(DecodeOutcome::Unsupported)
    }
}
