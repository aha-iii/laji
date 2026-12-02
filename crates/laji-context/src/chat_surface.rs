//! Chat 工具面：薄 system prompt 与 workspace 注入策略。

use laji_core::ChatSurfaceSection;

use crate::ContextHints;

pub use laji_system_prompt::CHAT_ROLE;

/// 用户仅上传/粘贴图片、无文字、无 @ 路径/选区/符号引用时，走 Vision 快路径（跳过索引预检索，Auto 面路由 Chat）。
pub fn is_media_only_turn(user_prompt: &str, hints: &ContextHints) -> bool {
    user_prompt.trim().is_empty()
        && !hints.media.is_empty()
        && !hints_request_workspace_context(hints)
}

/// 用户显式带上文件/选区/@ 引用时，仍注入 workspace / L2 上下文。
pub fn hints_request_workspace_context(hints: &ContextHints) -> bool {
    hints.open_files.iter().any(|p| !p.trim().is_empty())
        || hints.explicit_paths.iter().any(|p| !p.trim().is_empty())
        || !hints.selections.is_empty()
        || hints.has_code_range_refs()
        || !hints.folder_paths().is_empty()
        || hints.has_symbol_refs()
}

/// Chat 面 prompt / 预算策略（来自 `[context.chat_surface]`）。
#[derive(Debug, Clone, Copy, Default)]
pub struct ChatSurfacePolicy {
    pub active: bool,
    pub omit_workspace_context: bool,
    pub omit_project_rules: bool,
    pub omit_memory: bool,
}

impl ChatSurfacePolicy {
    pub fn inactive() -> Self {
        Self::default()
    }

    /// Chat / Creative 零工具面：按 `[context.chat_surface]` 构造 prompt 策略。
    pub fn for_zero_tool_surface(cfg: &ChatSurfaceSection) -> Self {
        Self {
            active: true,
            omit_workspace_context: cfg.omit_workspace_context,
            omit_project_rules: cfg.omit_project_rules,
            omit_memory: cfg.omit_memory,
        }
    }

    pub fn should_omit_environment(&self, hints: &ContextHints) -> bool {
        self.active && self.omit_workspace_context && !hints_request_workspace_context(hints)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{MediaHint, MediaSource};

    fn png_hint(path: &str) -> MediaHint {
        MediaHint {
            path: path.into(),
            mime_type: "image/png".into(),
            source: MediaSource::User,
        }
    }

    #[test]
    fn media_only_when_empty_prompt_and_media_only() {
        let hints = ContextHints {
            media: vec![png_hint(".laji/paste/x.png")],
            ..Default::default()
        };
        assert!(is_media_only_turn("", &hints));
        assert!(!is_media_only_turn("describe", &hints));
    }

    #[test]
    fn media_only_false_when_explicit_path_present() {
        let hints = ContextHints {
            media: vec![png_hint("x.png")],
            explicit_paths: vec!["src/a.rs".into()],
            ..Default::default()
        };
        assert!(!is_media_only_turn("", &hints));
    }
}
