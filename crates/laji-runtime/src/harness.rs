//! Harness 注册表：Loop 后端 + Tool provider 组装与 preset 解析。

use std::collections::HashMap;
use std::sync::Arc;

use laji_core::{
    AgentError, AgentResult, CapabilitiesSection, CapabilityPreset, HarnessPresetCatalog,
    HarnessRunPatch, ResolvedPreset, ToolProvider, DEFAULT_LOOP_BACKEND, DEFAULT_TOOL_PROVIDERS,
};
use laji_plugin::{load_registry, parse_manifest_file, plugins_registry_path, PresetContribution};
use laji_tools::{assemble_tool_registry, PluginToolProvider, ToolRegistry};

use crate::loop_backend::{LoopBackend, StandardLoopBackend};

/// 运行时 Harness：可插 Loop 后端与 Tool provider。
pub struct HarnessRegistry {
    capabilities: CapabilitiesSection,
    loop_backends: HashMap<String, Arc<dyn LoopBackend>>,
    tool_providers: HashMap<String, Arc<dyn ToolProvider>>,
    default_loop_backend: String,
    default_tool_providers: Vec<String>,
    plugin_presets: HashMap<String, ResolvedPreset>,
    harness_presets: HarnessPresetCatalog,
}

/// CreateRun preset 解析结果。
#[derive(Debug, Clone, Default)]
pub struct RunPresetResolution {
    pub capability: Option<ResolvedPreset>,
    pub harness_patch: Option<HarnessRunPatch>,
}

impl HarnessRegistry {
    pub fn new(caps: &CapabilitiesSection, harness_presets: HarnessPresetCatalog) -> Self {
        let mut reg = Self {
            capabilities: caps.clone(),
            loop_backends: HashMap::new(),
            tool_providers: HashMap::new(),
            default_loop_backend: if caps.default_loop_backend.is_empty() {
                DEFAULT_LOOP_BACKEND.to_string()
            } else {
                caps.default_loop_backend.clone()
            },
            default_tool_providers: if caps.default_tool_providers.is_empty() {
                DEFAULT_TOOL_PROVIDERS
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            } else {
                caps.default_tool_providers.clone()
            },
            plugin_presets: HashMap::new(),
            harness_presets,
        };
        reg.register_loop_backend(Arc::new(StandardLoopBackend));
        reg.load_plugin_presets();
        reg
    }

    pub fn register_loop_backend(&mut self, backend: Arc<dyn LoopBackend>) {
        self.loop_backends.insert(backend.id().to_string(), backend);
    }

    pub fn register_tool_provider(&mut self, provider: Arc<dyn ToolProvider>) {
        self.tool_providers
            .insert(provider.id().to_string(), provider);
    }

    pub fn loop_backend(&self, id: &str) -> Option<Arc<dyn LoopBackend>> {
        self.loop_backends.get(id).cloned()
    }

    pub fn resolve_loop_backend_id(&self, preset: Option<&ResolvedPreset>) -> String {
        preset
            .and_then(|p| p.loop_backend.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or(self.default_loop_backend.as_str())
            .to_string()
    }

    pub fn resolve_tool_providers(&self, preset: Option<&ResolvedPreset>) -> Vec<String> {
        if let Some(p) = preset {
            if !p.tool_providers.is_empty() {
                return p.tool_providers.clone();
            }
        }
        self.default_tool_providers.clone()
    }

    /// 按名查找 preset（config + 插件）；不存在返回 None，不报错。
    pub fn try_resolve_preset(&self, name: &str) -> Option<ResolvedPreset> {
        let name = name.trim();
        if name.is_empty() {
            return None;
        }
        self.capabilities
            .resolve(name)
            .or_else(|| self.plugin_presets.get(name).cloned())
    }

    /// CreateRun preset 名 → capability + harness 覆盖（harness 别名优先）。
    pub fn resolve_run_preset(&self, requested: Option<&str>) -> AgentResult<RunPresetResolution> {
        let mut harness_patch = None;
        let capability_name = if let Some(name) = requested.filter(|s| !s.trim().is_empty()) {
            let name = name.trim();
            if let Some((cap, patch)) = self.harness_presets.resolve_alias(name) {
                harness_patch = Some(patch);
                Some(cap)
            } else {
                Some(name.to_string())
            }
        } else {
            None
        };
        let capability = if let Some(ref cap_name) = capability_name {
            self.try_resolve_preset(cap_name)
                .ok_or_else(|| AgentError::Other(format!("unknown preset {cap_name:?}")))?
                .into()
        } else {
            self.capabilities.resolve_for_run(None)
        };
        Ok(RunPresetResolution {
            capability,
            harness_patch,
        })
    }

    /// CreateRun preset 名 → 已解析 capability（不含 harness 别名语义）。
    pub fn resolve_preset(&self, requested: Option<&str>) -> AgentResult<Option<ResolvedPreset>> {
        Ok(self.resolve_run_preset(requested)?.capability)
    }

    /// 按 provider 顺序组装完整工具表。
    pub async fn build_tool_registry(&self) -> AgentResult<ToolRegistry> {
        self.build_tool_registry_for_providers(&self.default_tool_providers)
            .await
    }

    pub async fn build_tool_registry_for_providers(
        &self,
        provider_ids: &[String],
    ) -> AgentResult<ToolRegistry> {
        let mut providers: Vec<Arc<dyn ToolProvider>> = Vec::new();
        for id in provider_ids {
            let id = id.trim();
            if id.is_empty() {
                continue;
            }
            if id == "plugin" {
                providers.extend(PluginToolProvider::load_all());
                continue;
            }
            if let Some(p) = self.tool_providers.get(id) {
                providers.push(p.clone());
            }
        }
        let registry = assemble_tool_registry(&providers).await?;
        // 「拉」闸工具（`builtin:read_cleared_result`）由 `RunExecutor::deps` 按
        // `[context.gates]` 注册。**不在这里注册**：本函数拿不到闸门配置，
        // 硬注册会让 `pull_cleared_result=false` 关不掉（工具仍留在 schema 里，模型会白试一次）。
        Ok(registry)
    }

    fn load_plugin_presets(&mut self) {
        let registry_path = plugins_registry_path();
        let Ok(reg) = load_registry(&registry_path) else {
            return;
        };
        for (plugin_id, rec) in &reg.installed {
            if !reg.enabled.get(plugin_id).copied().unwrap_or(false) {
                continue;
            }
            let manifest_path = std::path::Path::new(&rec.path).join("laji.plugin.toml");
            let Ok(manifest) = parse_manifest_file(&manifest_path) else {
                continue;
            };
            for c in manifest.contributions.presets {
                if let Some(resolved) = preset_from_contribution(plugin_id, &c, &self.capabilities)
                {
                    self.plugin_presets.insert(resolved.name.clone(), resolved);
                }
            }
        }
    }
}

fn preset_from_contribution(
    plugin_id: &str,
    c: &PresetContribution,
    caps: &CapabilitiesSection,
) -> Option<ResolvedPreset> {
    if c.id.trim().is_empty() {
        return None;
    }
    let name = if c.id.contains('/') {
        c.id.clone()
    } else {
        format!("plugin:{plugin_id}/{}", c.id)
    };
    let mut preset = CapabilityPreset {
        name: name.clone(),
        description: c.description.clone(),
        tools_allow: c.tools_allow.clone(),
        tools_deny: c.tools_deny.clone(),
        approval_mode: c.approval_mode.clone(),
        loop_backend: c.loop_backend.clone(),
        tool_providers: c.tool_providers.clone(),
        ..Default::default()
    };
    if !c.extends.is_empty() {
        if let Some(base) = caps.resolve(&c.extends) {
            merge_preset_from_resolved(&mut preset, &base);
        }
    }
    Some(ResolvedPreset::from_config(&preset))
}

fn merge_preset_from_resolved(target: &mut CapabilityPreset, base: &ResolvedPreset) {
    if target.loop_backend.is_empty() {
        target.loop_backend = base.loop_backend.clone().unwrap_or_default();
    }
    if target.tool_providers.is_empty() {
        target.tool_providers = base.tool_providers.clone();
    }
    if target.approval_mode.is_empty() {
        target.approval_mode = base.approval_mode.clone().unwrap_or_default();
    }
}

impl Default for HarnessRegistry {
    fn default() -> Self {
        Self::new(
            &CapabilitiesSection::default(),
            HarnessPresetCatalog::builtin().expect("builtin harness presets"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_loop_backend_registered() {
        let reg = HarnessRegistry::default();
        assert!(reg.loop_backend("standard").is_some());
        assert_eq!(reg.resolve_loop_backend_id(None), "standard");
    }

    #[tokio::test]
    async fn assembles_builtin_tools() {
        let mut reg = HarnessRegistry::default();
        reg.register_tool_provider(Arc::new(laji_tools::BuiltinToolProvider::new(
            laji_core::WindowsShell::default(),
        )));
        let tools = reg
            .build_tool_registry_for_providers(&["builtin".into()])
            .await
            .unwrap();
        assert!(tools.get("builtin:read_file").is_some());
    }
}
