//! Section 贡献者注册表（内置 + 插件 extension）。

use std::sync::Arc;

use laji_core::{
    ports::system_prompt::PromptSectionContributor, ContributorTrust, SectionSlot,
    SystemPromptInput,
};

use crate::contributors::register_builtins;
use crate::profile_catalog::PromptProfileCatalog;

/// 按 slot 聚合 builtin 与 extension 贡献者。
pub struct PromptSectionRegistry {
    builtins: Vec<Arc<dyn PromptSectionContributor>>,
    extensions: Vec<Arc<dyn PromptSectionContributor>>,
}

impl Default for PromptSectionRegistry {
    fn default() -> Self {
        Self::with_builtins()
    }
}

impl PromptSectionRegistry {
    pub fn new() -> Self {
        Self {
            builtins: Vec::new(),
            extensions: Vec::new(),
        }
    }

    pub fn with_builtins() -> Self {
        let mut reg = Self::new();
        register_builtins(&mut reg);
        reg
    }

    pub fn register_builtin(&mut self, contributor: Arc<dyn PromptSectionContributor>) {
        debug_assert!(matches!(contributor.trust(), ContributorTrust::Trusted));
        self.builtins.push(contributor);
    }

    pub fn register_extension(&mut self, contributor: Arc<dyn PromptSectionContributor>) {
        debug_assert!(
            matches!(contributor.trust(), ContributorTrust::Extension { .. }),
            "only Extension trust contributors belong in registry extensions"
        );
        self.extensions.push(contributor);
    }

    pub fn extensions(&self) -> &[Arc<dyn PromptSectionContributor>] {
        &self.extensions
    }

    /// 已注册 contributor 的 slot（加载期校验用）。
    pub fn slot_of(&self, id: &str) -> Option<SectionSlot> {
        self.all_contributors()
            .iter()
            .find(|c| c.id() == id)
            .map(|c| c.slot())
    }

    /// 某 slot 下 applicable 段，按 priority 排序后返回正文。
    pub fn render_slot(
        &self,
        slot: SectionSlot,
        input: &SystemPromptInput<'_>,
        catalog: &PromptProfileCatalog,
        profile_name: &str,
    ) -> Vec<String> {
        self.render_slot_fragments(slot, input, catalog, profile_name)
            .into_iter()
            .map(|(text, _)| text)
            .collect()
    }

    pub(crate) fn render_slot_fragments(
        &self,
        slot: SectionSlot,
        input: &SystemPromptInput<'_>,
        catalog: &PromptProfileCatalog,
        profile_name: &str,
    ) -> Vec<(String, bool)> {
        let mut items: Vec<_> = self
            .all_contributors()
            .iter()
            .filter(|c| {
                if c.slot() != slot {
                    return false;
                }
                if matches!(c.trust(), ContributorTrust::Extension { .. }) {
                    catalog.allows_slot(profile_name, slot)
                } else {
                    catalog.allows_contributor(profile_name, c.id())
                }
            })
            .filter(|c| c.applies(input))
            .filter_map(|c| c.render(input).map(|s| (c.priority(), s, c.varies_with_user_prompt())))
            .collect();
        items.sort_by_key(|(priority, _, _)| *priority);
        items.into_iter().map(|(_, text, varies)| (text, varies)).collect()
    }

    fn all_contributors(&self) -> Vec<&Arc<dyn PromptSectionContributor>> {
        let mut out: Vec<_> = self.builtins.iter().collect();
        out.extend(self.extensions.iter());
        out
    }
}
