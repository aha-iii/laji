//! Local `plugins-registry.json` reader (Desktop install state).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RegistryError {
    #[error("read registry: {0}")]
    Io(#[from] std::io::Error),
    #[error("parse registry: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginContributionsRecord {
    pub skills: Vec<String>,
    pub mcp: Vec<String>,
    pub rules: Vec<String>,
    pub workbench: Vec<String>,
    pub context_layers: Vec<String>,
    pub experts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginInstalledRecord {
    pub version: String,
    pub path: String,
    pub installed_at: String,
    pub contributions: PluginContributionsRecord,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PluginsRegistry {
    pub installed: HashMap<String, PluginInstalledRecord>,
    pub enabled: HashMap<String, bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRuntimeView {
    pub id: String,
    pub version: String,
    pub path: PathBuf,
    pub enabled: bool,
    pub skill_count: usize,
    pub mcp_count: usize,
    pub rule_count: usize,
    pub workbench_count: usize,
    pub context_layer_count: usize,
    pub expert_count: usize,
}

/// Registry file path; override with `LAJI_CONFIG_DIR` / `LAJI_DATA_DIR`.
pub fn plugins_registry_path() -> PathBuf {
    if let Ok(dir) = std::env::var("LAJI_CONFIG_DIR") {
        return PathBuf::from(dir).join("plugins-registry.json");
    }
    if let Ok(dir) = std::env::var("LAJI_DATA_DIR") {
        return PathBuf::from(dir).join("plugins-registry.json");
    }
    laji_core::config_dir().join("plugins-registry.json")
}

pub fn load_registry(path: &Path) -> Result<PluginsRegistry, RegistryError> {
    let text = std::fs::read_to_string(path)?;
    parse_registry_json(&text)
}

pub fn parse_registry_json(text: &str) -> Result<PluginsRegistry, RegistryError> {
    let v: Value = serde_json::from_str(text)?;
    let mut reg = PluginsRegistry::default();
    if let Some(installed) = v.get("installed").and_then(|o| o.as_object()) {
        for (id, row) in installed {
            let Some(obj) = row.as_object() else { continue };
            let version = obj
                .get("version")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let path = obj
                .get("path")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let installed_at = obj
                .get("installedAt")
                .or_else(|| obj.get("installed_at"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let mut skills = Vec::new();
            let mut mcp = Vec::new();
            let mut rules = Vec::new();
            let mut workbench = Vec::new();
            let mut context_layers = Vec::new();
            let mut experts = Vec::new();
            if let Some(c) = obj.get("contributions").and_then(|x| x.as_object()) {
                if let Some(arr) = c.get("skills").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            skills.push(name.to_string());
                        }
                    }
                }
                if let Some(arr) = c.get("mcp").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            mcp.push(name.to_string());
                        }
                    }
                }
                if let Some(arr) = c.get("rules").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            rules.push(name.to_string());
                        }
                    }
                }
                if let Some(arr) = c.get("workbench").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            workbench.push(name.to_string());
                        }
                    }
                }
                if let Some(arr) = c.get("context_layers").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            context_layers.push(name.to_string());
                        }
                    }
                }
                if let Some(arr) = c.get("experts").and_then(|x| x.as_array()) {
                    for s in arr {
                        if let Some(name) = s.as_str() {
                            experts.push(name.to_string());
                        }
                    }
                }
            }
            reg.installed.insert(
                id.clone(),
                PluginInstalledRecord {
                    version,
                    path,
                    installed_at,
                    contributions: PluginContributionsRecord {
                        skills,
                        mcp,
                        rules,
                        workbench,
                        context_layers,
                        experts,
                    },
                },
            );
        }
    }
    if let Some(enabled) = v.get("enabled").and_then(|o| o.as_object()) {
        for (id, val) in enabled {
            if let Some(on) = val.as_bool() {
                reg.enabled.insert(id.clone(), on);
            }
        }
    }
    Ok(reg)
}

pub fn list_runtime_plugins(registry: &PluginsRegistry) -> Vec<PluginRuntimeView> {
    let mut out: Vec<_> = registry
        .installed
        .iter()
        .map(|(id, rec)| PluginRuntimeView {
            id: id.clone(),
            version: rec.version.clone(),
            path: PathBuf::from(&rec.path),
            enabled: registry.enabled.get(id).copied().unwrap_or(true),
            skill_count: rec.contributions.skills.len(),
            mcp_count: rec.contributions.mcp.len(),
            rule_count: rec.contributions.rules.len(),
            workbench_count: rec.contributions.workbench.len(),
            context_layer_count: rec.contributions.context_layers.len(),
            expert_count: rec.contributions.experts.len(),
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn loads_registry_and_lists_enabled() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("plugins-registry.json");
        let json = r#"{
  "installed": {
    "com.example.demo": {
      "version": "1.0.0",
      "path": "/tmp/demo",
      "installedAt": "2026-01-01T00:00:00.000Z",
      "contributions": { "skills": ["demo-skill"], "mcp": [] }
    }
  },
  "enabled": { "com.example.demo": true }
}"#;
        let mut f = std::fs::File::create(&path).expect("create");
        f.write_all(json.as_bytes()).expect("write");

        let reg = load_registry(&path).expect("load");
        let rows = list_runtime_plugins(&reg);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "com.example.demo");
        assert!(rows[0].enabled);
        assert_eq!(rows[0].skill_count, 1);
    }
}
