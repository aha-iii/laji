//! Laji plugin manifest (`laji.plugin.toml`) and local install directory helpers.
//!
//! v1: parse/validate manifest + read plugins-registry.json; Desktop applies contributions.

mod manifest;
mod registry;

pub use manifest::{
    parse_manifest, parse_manifest_file, ContextLayerContribution, EventSubscriptionContribution,
    ExpertContribution, HookContribution, McpContribution, PluginManifest, PresetContribution,
    PromptSectionContribution, RuleContribution, SkillContribution, ToolContribution,
    WorkbenchContribution,
};
pub use registry::{
    list_runtime_plugins, load_registry, plugins_registry_path, PluginContributionsRecord,
    PluginInstalledRecord, PluginRuntimeView, PluginsRegistry,
};
