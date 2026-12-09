//! # laji-media
//!
//! Media Plane 领域逻辑：附件分类、workspace 内 resolve、Vision 预算与降级。
//!
//! ## 不变量
//!
//! - 所有路径经 [`laji_core::resolve_in_workspace`] canonical 后再读盘。
//! - 单文件 / 合计字节硬上限来自 `[context.media]`（见 [`MediaLimits`]）。
//! - **不**把 image base64 写入 store；持久化用 `WorkspacePath` + mime。
//! - IO 仅在本 crate；`laji-model` adapter 只做 HTTP 映射。
//!
//! ## 分层
//!
//! ```text
//! laji-context (编排) → facade → classifier / resolver / budget / fallback
//! laji-model (adapter) ← materialize_images
//! ```

mod archive;
mod budget;
pub mod caption_store;
mod classifier;
mod decoders;
mod downsample;
mod facade;
mod fallback;
mod guard;
mod mime;
mod path_detect;
pub mod probe;
mod resolver;
mod video;

pub use archive::{archive_metadata_line, classify_archive_format};
pub use budget::apply_image_budget;
pub use caption_store::{
    read_caption, record_attach_metadata, update_caption_text, write_caption, ImageCaption,
};
pub use classifier::{classify_path, classify_resolved};
pub use decoders::MediaDecoderRegistry;
pub use downsample::{downsample_bytes, DownsampleOutcome};
pub use facade::{materialize_images, resolve_run_media, RunMediaInput};
pub use fallback::apply_vision_fallback;
pub use guard::sanitize_history_images;
pub use mime::{
    is_image_extension, is_image_mime, is_vision_mime, looks_like_svg, mime_from_path,
    sniff_image_mime, VISION_MIMES,
};
pub use path_detect::{
    detect_existing_image_paths, detect_image_paths_in_prompt, strip_detected_image_paths,
};
pub use probe::{
    dims_from_base64_prefix, dims_from_bytes, estimate_vision_tokens, image_tokens_in,
    tokens_for_image, FALLBACK_IMAGE_TOKENS,
};
pub use resolver::{materialize_resolved, resolve_image_file, resolve_image_file_fitted};
pub use video::{extract_frames, frames_dir_for, FrameExtractConfig};
