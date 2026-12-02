use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{Tool, ToolKind, ToolProvider};
use laji_plugin::{load_registry, parse_manifest_file, plugins_registry_path, ToolContribution};

use super::command_tool::CommandTool;

/// 单个插件的工具 provider；id = `plugin:<plugin.id>`。
pub struct PluginToolProvider {
    provider_id: String,
    plugin_root: PathBuf,
}

impl PluginToolProvider {
    pub fn new(plugin_id: &str, plugin_root: PathBuf) -> Self {
        Self {
            provider_id: format!("plugin:{plugin_id}"),
            plugin_root,
        }
    }

    fn tool_kind(kind: &str) -> ToolKind {
        match kind.trim().to_ascii_lowercase().as_str() {
            "readonly" | "read_only" => ToolKind::ReadOnly,
            "write" => ToolKind::Write,
            _ => ToolKind::Execute,
        }
    }

    fn load_tools(
        plugin_id: &str,
        plugin_root: &Path,
    ) -> laji_core::AgentResult<Vec<Arc<dyn Tool>>> {
        let manifest_path = plugin_root.join("laji.plugin.toml");
        if !manifest_path.is_file() {
            return Ok(Vec::new());
        }
        let manifest = parse_manifest_file(&manifest_path).map_err(|e| {
            laji_core::AgentError::Other(format!("plugin manifest {plugin_id}: {e}"))
        })?;
        let mut out: Vec<Arc<dyn Tool>> = Vec::new();
        for ToolContribution {
            id,
            description,
            command,
            args,
            parameters_schema,
            kind,
            timeout_ms,
        } in manifest.contributions.tools
        {
            if command.trim().is_empty() {
                continue;
            }
            let schema = if parameters_schema.is_null() {
                serde_json::json!({"type": "object", "properties": {}})
            } else {
                parameters_schema
            };
            out.push(Arc::new(CommandTool::new(
                plugin_id,
                &id,
                description,
                schema,
                Self::tool_kind(&kind),
                command,
                args,
                plugin_root.to_path_buf(),
                timeout_ms,
            )));
        }
        Ok(out)
    }

    /// 扫描 enabled 插件，每个插件一个 provider。
    pub fn load_all() -> Vec<Arc<dyn ToolProvider>> {
        let registry_path = plugins_registry_path();
        let Ok(reg) = load_registry(&registry_path) else {
            return Vec::new();
        };
        reg.installed
            .iter()
            .filter(|(id, _)| reg.enabled.get(*id).copied().unwrap_or(false))
            .map(|(id, rec)| {
                Arc::new(Self::new(id, PathBuf::from(&rec.path))) as Arc<dyn ToolProvider>
            })
            .collect()
    }
}

#[async_trait]
impl ToolProvider for PluginToolProvider {
    fn id(&self) -> &str {
        &self.provider_id
    }

    async fn tools(&self) -> laji_core::AgentResult<Vec<Arc<dyn Tool>>> {
        let plugin_id = self
            .provider_id
            .strip_prefix("plugin:")
            .unwrap_or(&self.provider_id);
        Self::load_tools(plugin_id, &self.plugin_root)
    }
}
