//! 插件 `contributions.prompt_sections` → Composer registry。

use std::path::Path;
use std::sync::Arc;

use laji_plugin::{parse_manifest_file, PromptSectionContribution};
use laji_system_prompt::{
    Composer, FilePromptSectionContributor, ProfileCatalogError, PromptProfileCatalog,
    PromptSectionRegistry,
};

/// 从 manifest 声明注册 prompt section。
pub fn load_manifest_prompt_sections(
    registry: &mut PromptSectionRegistry,
    plugin_id: &str,
    plugin_root: &Path,
    sections: &[PromptSectionContribution],
) {
    for sec in sections {
        let path = plugin_root.join(&sec.path);
        if !path.is_file() {
            continue;
        }
        let profile_names: Vec<String> = sec.profiles.clone();
        registry.register_extension(Arc::new(FilePromptSectionContributor::new(
            plugin_id,
            &sec.id,
            path,
            sec.priority,
            profile_names,
            sec.max_chars,
        )));
    }
}

/// 扫描 enabled 插件目录中的 `laji.plugin.toml`。
pub fn ingest_enabled_plugin_prompt_sections(registry: &mut PromptSectionRegistry) {
    let registry_path = laji_plugin::plugins_registry_path();
    let Ok(reg) = laji_plugin::load_registry(&registry_path) else {
        return;
    };
    for (id, rec) in &reg.installed {
        if !reg.enabled.get(id).copied().unwrap_or(false) {
            continue;
        }
        let root = Path::new(&rec.path);
        let manifest_path = root.join("laji.plugin.toml");
        let Ok(manifest) = parse_manifest_file(&manifest_path) else {
            continue;
        };
        load_manifest_prompt_sections(registry, id, root, &manifest.contributions.prompt_sections);
    }
}

/// 内置 contributors + 已安装插件 sections + profile catalog（可选 overlay）。
pub fn build_system_prompt_composer(
    prompt_profiles_overlay: Option<&Path>,
) -> Result<Arc<Composer>, ProfileCatalogError> {
    let catalog = Arc::new(PromptProfileCatalog::load_builtin_with_overlay(
        prompt_profiles_overlay,
    )?);
    let mut registry = PromptSectionRegistry::with_builtins();
    ingest_enabled_plugin_prompt_sections(&mut registry);
    // 加载期 fail-fast：routes 指向不存在的 profile、或白名单里的 contributor/slot 打架，
    // 都在这里变成启动失败，而不是运行期静默丢段。
    catalog.validate(&registry)?;
    Ok(Arc::new(Composer::with_registry_and_catalog(
        registry, catalog,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::SystemPromptComposerPort;
    use laji_core::{StaticPromptOptions, SystemPromptInput};
    use laji_plugin::parse_manifest;
    use tempfile::tempdir;

    #[test]
    fn manifest_prompt_section_loads_into_composer() {
        let dir = tempdir().unwrap();
        let plugin_root = dir.path().join("plug");
        std::fs::create_dir_all(&plugin_root).unwrap();
        std::fs::write(
            plugin_root.join("extra.md"),
            "# Team glossary\nUse SyncPlan for deploy.",
        )
        .unwrap();
        let manifest = r#"
[plugin]
id = "com.example.prompt"
name = "Prompt"
version = "1.0.0"

[[contributions.prompt_sections]]
id = "team-glossary"
path = "extra.md"
profiles = ["code_auto"]
"#;
        let m = parse_manifest(manifest).unwrap();
        let mut reg = PromptSectionRegistry::with_builtins();
        load_manifest_prompt_sections(
            &mut reg,
            "com.example.prompt",
            &plugin_root,
            &m.contributions.prompt_sections,
        );
        let composer = Composer::with_registry(reg);
        let opts = StaticPromptOptions {
            approval_mode: laji_core::ApprovalMode::Auto,
            ..Default::default()
        };
        let text = composer.compose_static(SystemPromptInput {
            tools: &[],
            opts: &opts,
            user_prompt: "hi",
            profile_name: None,
        });
        assert!(text.contains("Plugin prompt: team-glossary"));
        assert!(text.contains("SyncPlan"));
    }
}
