//! ExtensionRegistry：聚合 context layers 与 runtime backends。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use laji_core::{ContextLayer, RuntimeBackend};
use laji_plugin::{load_registry, ContextLayerContribution, PluginsRegistry};

use crate::context_layer::FileContextLayer;
use crate::docker_runtime_backend::DockerRuntimeBackend;
use crate::k8s_runtime_backend::K8sRuntimeBackend;
use crate::local_runtime_backend::LocalRuntimeBackend;

/// 运行时扩展注册表。
#[derive(Default)]
pub struct ExtensionRegistry {
    context_layers: Vec<Arc<dyn ContextLayer>>,
    runtime_backends: HashMap<String, Arc<dyn RuntimeBackend>>,
}

impl ExtensionRegistry {
    pub fn new() -> Self {
        let mut reg = Self::default();
        reg.register_runtime_backend(Arc::new(LocalRuntimeBackend::new()));
        reg.register_runtime_backend(Arc::new(DockerRuntimeBackend::default()));
        reg.register_runtime_backend(Arc::new(K8sRuntimeBackend::default()));
        reg
    }

    pub fn register_context_layer(&mut self, layer: Arc<dyn ContextLayer>) {
        self.context_layers.push(layer);
        self.context_layers.sort_by_key(|l| l.priority());
    }

    pub fn register_runtime_backend(&mut self, backend: Arc<dyn RuntimeBackend>) {
        self.runtime_backends
            .insert(backend.id().to_string(), backend);
    }

    pub fn context_layers(&self) -> &[Arc<dyn ContextLayer>] {
        &self.context_layers
    }

    pub fn render_context_layers(&self, max_chars: usize) -> Option<String> {
        if max_chars == 0 || self.context_layers.is_empty() {
            return None;
        }
        let mut parts: Vec<String> = Vec::new();
        let mut budget = max_chars;
        for layer in &self.context_layers {
            if budget == 0 {
                break;
            }
            if let Some(text) = layer.render(budget) {
                let block = format!("### Plugin layer: {}\n{}", layer.id(), text);
                budget = budget.saturating_sub(block.len());
                parts.push(block);
            }
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("\n\n"))
        }
    }

    pub fn runtime_backend(&self, id: &str) -> Option<Arc<dyn RuntimeBackend>> {
        self.runtime_backends.get(id).cloned()
    }

    /// 从 Desktop 插件 registry 加载 enabled 包的 context layers。
    pub fn load_plugin_context_layers(&mut self) {
        let registry_path = laji_plugin::plugins_registry_path();
        let Ok(reg) = load_registry(&registry_path) else {
            return;
        };
        self.ingest_plugins_registry(&reg);
    }

    fn ingest_plugins_registry(&mut self, reg: &PluginsRegistry) {
        for (id, rec) in &reg.installed {
            if !reg.enabled.get(id).copied().unwrap_or(false) {
                continue;
            }
            let plugin_root = Path::new(&rec.path);
            for layer_name in &rec.contributions.context_layers {
                let path = plugin_root.join("context-layers").join(layer_name);
                if path.is_file() {
                    self.register_context_layer(Arc::new(FileContextLayer::new(
                        format!("{id}:{layer_name}"),
                        100,
                        path,
                    )));
                }
            }
        }
    }

    /// 从 manifest 贡献声明加载（测试 / 侧载）。
    pub fn load_manifest_layers(
        &mut self,
        plugin_id: &str,
        plugin_root: &Path,
        layers: &[ContextLayerContribution],
    ) {
        for layer in layers {
            let path = plugin_root.join(&layer.path);
            if path.is_file() {
                self.register_context_layer(Arc::new(FileContextLayer::new(
                    format!("{}:{}", plugin_id, layer.id),
                    layer.priority,
                    path,
                )));
            }
        }
    }
}
