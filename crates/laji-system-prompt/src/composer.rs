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
    fn fragments(&self, input: SystemPromptInput<'_>) -> Vec<(String, bool)> {
        let profile_name = self.effective_profile_name(input);
        let effective = SystemPromptInput {
            profile_name: Some(profile_name),
            ..input
        };
        let mut parts = Vec::new();
        for slot in SectionSlot::CANONICAL_ORDER {
            if !self.catalog.allows_slot(profile_name, *slot) {
                continue;
            }
            let frags = self
                .registry
                .render_slot_fragments(*slot, &effective, &self.catalog, profile_name);
            parts.extend(frags);
        }
        parts
    }
}

impl SystemPromptComposerPort for Composer {
    fn compose_static(&self, input: SystemPromptInput<'_>) -> String {
        self.fragments(input)
            .into_iter()
            .map(|(text, _)| text)
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    fn compose_envelope(&self, input: SystemPromptInput<'_>) -> (String, String) {
        let mut stable = Vec::new();
        let mut dynamic = Vec::new();
        for (text, varies) in self.fragments(input) {
            if varies {
                dynamic.push(text);
            } else {
                stable.push(text);
            }
        }
        (stable.join("\n\n"), dynamic.join("\n\n"))
    }
}
