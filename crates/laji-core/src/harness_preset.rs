//! Harness 场景 preset：`presets/harness.toml` 别名 → capability + Run 级覆盖。

use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

const BUILTIN_HARNESS: &str = include_str!("../../../presets/harness.toml");

#[derive(Debug, Clone, Deserialize)]
struct HarnessPresetFile {
    #[serde(default)]
    presets: HashMap<String, HarnessPresetEntry>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct HarnessPresetEntry {
    /// `[[capabilities.presets]].name`
    pub capability: String,
    /// `chat` | `code` | `creative`；空 = 不覆盖 tool_surface。
    #[serde(default)]
    pub tool_surface: String,
    /// 覆盖 `[context.intent_routing].auto_route_general`（仅此 Run）。
    #[serde(default)]
    pub auto_route_general: Option<bool>,
}

/// Run 级 harness 覆盖（不写入 SQLite）。
#[derive(Debug, Clone, Default)]
pub struct HarnessRunPatch {
    pub tool_surface: Option<crate::ToolSurface>,
    pub auto_route_general: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct HarnessPresetCatalog {
    entries: HashMap<String, HarnessPresetEntry>,
}

#[derive(Debug, thiserror::Error)]
pub enum HarnessPresetError {
    #[error("parse harness toml: {0}")]
    Toml(#[from] toml::de::Error),
    #[error("read harness file: {0}")]
    Io(#[from] std::io::Error),
}

impl HarnessPresetCatalog {
    pub fn builtin() -> Result<Self, HarnessPresetError> {
        Self::parse(BUILTIN_HARNESS)
    }

    pub fn parse(text: &str) -> Result<Self, HarnessPresetError> {
        let file: HarnessPresetFile = toml::from_str(text)?;
        Ok(Self {
            entries: file.presets,
        })
    }

    pub fn load_builtin_with_overlay(path: Option<&Path>) -> Result<Self, HarnessPresetError> {
        let mut entries = Self::builtin()?.entries;
        if let Some(p) = path.filter(|p| p.is_file()) {
            let overlay = std::fs::read_to_string(p)?;
            let over: HarnessPresetFile = toml::from_str(&overlay)?;
            for (k, v) in over.presets {
                entries.insert(k, v);
            }
        }
        Ok(Self { entries })
    }

    /// 若 `name` 为 harness 别名，返回 (capability preset 名, Run patch)。
    pub fn resolve_alias(&self, name: &str) -> Option<(String, HarnessRunPatch)> {
        let name = name.trim();
        let entry = self.entries.get(name)?;
        let cap = entry.capability.trim();
        if cap.is_empty() {
            return None;
        }
        let tool_surface = parse_tool_surface(&entry.tool_surface);
        Some((
            cap.to_string(),
            HarnessRunPatch {
                tool_surface,
                auto_route_general: entry.auto_route_general,
            },
        ))
    }
}

fn parse_tool_surface(s: &str) -> Option<crate::ToolSurface> {
    match s.trim().to_ascii_lowercase().as_str() {
        "" | "unspecified" | "auto" => None,
        "chat" => Some(crate::ToolSurface::Chat),
        "code" => Some(crate::ToolSurface::Code),
        "creative" => Some(crate::ToolSurface::Creative),
        // `"pet"` 同 `ToolSurface::parse_config`：遗留 preset 里可能写着旧名。
        "companion" | "pet" => Some(crate::ToolSurface::Companion),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daily_chat_resolves_capability_and_patch() {
        let cat = HarnessPresetCatalog::builtin().unwrap();
        let (cap, patch) = cat.resolve_alias("daily_chat").unwrap();
        assert_eq!(cap, "feature-dev");
        assert_eq!(patch.tool_surface, Some(crate::ToolSurface::Chat));
        assert_eq!(patch.auto_route_general, Some(true));
    }
}
