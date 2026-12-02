//! 安装内置工具清单（`tools/manifest.json`）与启动自检。

use std::collections::HashSet;

use serde::Deserialize;

use crate::ToolRegistry;

const MANIFEST_JSON: &str =
    include_str!("../../../apps/desktop/src/shared/builtin-tools-manifest.json");

#[derive(Debug, Deserialize)]
struct ToolManifest {
    core_required: Vec<String>,
}

/// 启动时应存在的核心 builtin；缺失则返回列表（供 daemon 打 warn）。
pub fn missing_core_tools(registry: &ToolRegistry) -> Vec<String> {
    let manifest: ToolManifest = match serde_json::from_str(MANIFEST_JSON) {
        Ok(m) => m,
        Err(_) => return Vec::new(),
    };
    let names: Vec<String> = registry.definitions().into_iter().map(|d| d.name).collect();
    let registered: HashSet<&str> = names.iter().map(|s| s.as_str()).collect();
    manifest
        .core_required
        .into_iter()
        .filter(|name| !registered.contains(name.as_str()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::WindowsShell;

    #[test]
    fn default_registry_has_all_core_tools() {
        let reg = ToolRegistry::builtin_with_shell(WindowsShell::default());
        assert!(missing_core_tools(&reg).is_empty());
    }
}
