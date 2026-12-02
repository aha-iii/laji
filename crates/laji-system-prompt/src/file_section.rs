//! 插件 manifest 文件段 → [`PromptSectionContributor`]。

use std::path::PathBuf;

use laji_core::{
    ports::system_prompt::PromptSectionContributor, ContributorTrust, SectionSlot,
    SystemPromptInput,
};

const DEFAULT_MAX_CHARS: usize = 4096;

/// 从插件包内 markdown/text 加载 static extension 段。
pub struct FilePromptSectionContributor {
    plugin_id: String,
    section_id: String,
    path: PathBuf,
    priority: i32,
    /// 空 = 所有 profile；否则与 catalog profile 名匹配（如 `code_auto`）。
    profile_names: Vec<String>,
    max_chars: usize,
}

impl FilePromptSectionContributor {
    pub fn new(
        plugin_id: impl Into<String>,
        section_id: impl Into<String>,
        path: PathBuf,
        priority: i32,
        profile_names: Vec<String>,
        max_chars: usize,
    ) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            section_id: section_id.into(),
            path,
            priority,
            profile_names,
            max_chars: if max_chars == 0 {
                DEFAULT_MAX_CHARS
            } else {
                max_chars
            },
        }
    }

    fn profile_ok(&self, profile_name: Option<&str>) -> bool {
        self.profile_names.is_empty()
            || profile_name
                .map(|n| self.profile_names.iter().any(|p| p.eq_ignore_ascii_case(n)))
                .unwrap_or(false)
    }
}

impl PromptSectionContributor for FilePromptSectionContributor {
    fn id(&self) -> &str {
        &self.section_id
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::Extension
    }

    fn priority(&self) -> i32 {
        self.priority
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Extension {
            plugin_id: self.plugin_id.clone(),
        }
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        self.profile_ok(input.profile_name)
    }

    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String> {
        let _ = input;
        let text = std::fs::read_to_string(&self.path).ok()?;
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        let body = if trimmed.chars().count() > self.max_chars {
            format!(
                "{}… (plugin prompt section truncated)",
                trimmed.chars().take(self.max_chars).collect::<String>()
            )
        } else {
            trimmed.to_string()
        };
        Some(format!("### Plugin prompt: {}\n{body}", self.section_id))
    }
}
