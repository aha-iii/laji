//! 默认 static system Composer。

use std::sync::Arc;

use laji_core::{SectionSlot, SystemPromptComposerPort, SystemPromptInput};

use crate::profile_catalog::PromptProfileCatalog;
use crate::registry::PromptSectionRegistry;

pub struct Composer {
    registry: PromptSectionRegistry,
    catalog: Arc<PromptProfileCatalog>,
}

impl Default for Composer {
    fn default() -> Self {
        Self::new()
    }
}

impl Composer {
    pub fn new() -> Self {
        Self::with_catalog(Arc::new(
            PromptProfileCatalog::builtin().expect("builtin prompt profiles must parse"),
        ))
    }

    pub fn with_catalog(catalog: Arc<PromptProfileCatalog>) -> Self {
        Self {
            registry: PromptSectionRegistry::with_builtins(),
            catalog,
        }
    }

    pub fn with_registry_and_catalog(
        registry: PromptSectionRegistry,
        catalog: Arc<PromptProfileCatalog>,
    ) -> Self {
        Self { registry, catalog }
    }

    pub fn with_registry(registry: PromptSectionRegistry) -> Self {
        Self::with_registry_and_catalog(
            registry,
            Arc::new(PromptProfileCatalog::builtin().expect("builtin prompt profiles must parse")),
        )
    }

    pub fn catalog(&self) -> &PromptProfileCatalog {
        &self.catalog
    }

    pub fn registry_mut(&mut self) -> &mut PromptSectionRegistry {
        &mut self.registry
    }

    fn effective_profile_name<'a>(&'a self, input: SystemPromptInput<'a>) -> &'a str {
        if let Some(name) = input.profile_name {
            name
        } else {
            self.catalog.resolve_profile_name(input.opts)
        }
    }
}

impl SystemPromptComposerPort for Composer {
    fn compose_static(&self, input: SystemPromptInput<'_>) -> String {
        let profile_name = self.effective_profile_name(input);
        let effective = SystemPromptInput {
            profile_name: Some(profile_name),
            ..input
        };
        let mut parts: Vec<String> = Vec::new();
        for slot in SectionSlot::CANONICAL_ORDER {
            if !self.catalog.allows_slot(profile_name, *slot) {
                continue;
            }
            let frags = self
                .registry
                .render_slot(*slot, &effective, &self.catalog, profile_name);
            if frags.is_empty() {
                continue;
            }
            parts.push(frags.join("\n\n"));
        }
        parts.join("\n\n")
    }
}
