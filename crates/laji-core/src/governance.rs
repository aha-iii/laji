//! Capability preset 与工具/技能名 glob 匹配。
//!
//! Preset 在 Run 创建时解析为 [`ResolvedPreset`]，用于：
//! - 过滤暴露给模型的工具列表（`ToolRegistry::filter_by_patterns`）；
//! - 在 [`GovernanceEngine`](crate::ports::governance::GovernanceEngine) 中做工具调用前门禁；
//! - 过滤注入 system prompt 的技能目录（`context::skills`）。

use serde::{Deserialize, Serialize};

use crate::error::{AgentError, AgentResult};

/// 极简 glob：仅 `*`（匹配任意长度）。与 policy crate 规则语法一致。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolPattern {
    parts: Vec<String>,
}

impl ToolPattern {
    pub fn new(pattern: &str) -> Self {
        Self {
            parts: pattern.split('*').map(str::to_string).collect(),
        }
    }

    pub fn matches(&self, text: &str) -> bool {
        if self.parts.len() == 1 {
            return self.parts[0] == text;
        }
        let mut rest = text;
        for (i, part) in self.parts.iter().enumerate() {
            if part.is_empty() {
                continue;
            }
            let first = i == 0;
            let last = i == self.parts.len() - 1;
            if first {
                let Some(r) = rest.strip_prefix(part.as_str()) else {
                    return false;
                };
                rest = r;
            } else if last {
                return rest.ends_with(part.as_str());
            } else {
                let Some(pos) = rest.find(part.as_str()) else {
                    return false;
                };
                rest = &rest[pos + part.len()..];
            }
        }
        true
    }
}

/// 单个能力 preset：`config.toml` 中 `[[capabilities.presets]]` 一段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CapabilityPreset {
    /// 唯一名字；CreateRun / spawn_subagent 引用。
    pub name: String,
    pub description: String,
    /// 非空 = 白名单：工具名须匹配至少一条；空 = 不限制（仍受 `tools_deny` 与全局 permissions）。
    #[serde(default)]
    pub tools_allow: Vec<String>,
    #[serde(default)]
    pub tools_deny: Vec<String>,
    /// 非空 = 技能名白名单（`SKILL.md` front matter `name`）；空 = 全部已发现技能。
    #[serde(default)]
    pub skills_allow: Vec<String>,
    #[serde(default)]
    pub skills_deny: Vec<String>,
    /// 覆盖 Run 审批模式：`ask` | `auto` | `read_only` | `plan`；空 = 沿用 CreateRun / 配置默认。
    #[serde(default)]
    pub approval_mode: String,
    /// 覆盖模型 profile（`[[model.profiles]].name`）；空 = 沿用 CreateRun 解析结果。
    #[serde(default)]
    pub model_profile: String,
    /// Loop 后端 id；空 = `[capabilities].default_loop_backend` 或 `standard`。
    #[serde(default)]
    pub loop_backend: String,
    /// 工具 provider 白名单：`builtin` | `mcp` | `index` | `plugin:<id>`；空 = 全局默认 providers。
    #[serde(default)]
    pub tool_providers: Vec<String>,
}

impl Default for CapabilityPreset {
    fn default() -> Self {
        Self {
            name: String::new(),
            description: String::new(),
            tools_allow: Vec::new(),
            tools_deny: Vec::new(),
            skills_allow: Vec::new(),
            skills_deny: Vec::new(),
            approval_mode: String::new(),
            model_profile: String::new(),
            loop_backend: String::new(),
            tool_providers: Vec::new(),
        }
    }
}

impl CapabilityPreset {
    pub fn validate(&self) -> AgentResult<()> {
        if self.name.trim().is_empty() {
            return Err(AgentError::Other(
                "[[capabilities.presets]]: name must not be empty".into(),
            ));
        }
        if !self.approval_mode.is_empty() {
            match self.approval_mode.as_str() {
                "ask" | "auto" | "read_only" | "readonly" | "plan" => {}
                other => {
                    return Err(AgentError::Other(format!(
                        "preset {:?}: approval_mode must be ask|auto|read_only|plan|debug, got {other:?}",
                        self.name
                    )));
                }
            }
        }
        Ok(())
    }
}

/// `[capabilities]` 段。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CapabilitiesSection {
    /// CreateRun 未指定 preset 时的默认值；空 = 无 preset。
    pub default_preset: String,
    /// 全局默认 Loop 后端；空 = `standard`。
    #[serde(default)]
    pub default_loop_backend: String,
    /// 全局默认 tool provider 顺序；空 = builtin + mcp + index。
    #[serde(default)]
    pub default_tool_providers: Vec<String>,
    /// Harness 场景 preset overlay 路径；空 = 仅内置 `presets/harness.toml`。
    #[serde(default)]
    pub harness_presets_path: String,
    #[serde(default)]
    pub presets: Vec<CapabilityPreset>,
}

impl CapabilitiesSection {
    pub fn validate(&self) -> AgentResult<()> {
        let mut names = std::collections::HashSet::new();
        for p in &self.presets {
            p.validate()?;
            if !names.insert(p.name.clone()) {
                return Err(AgentError::Other(format!(
                    "duplicate capabilities preset name {:?}",
                    p.name
                )));
            }
        }
        if !self.default_preset.is_empty() && self.resolve(&self.default_preset).is_none() {
            return Err(AgentError::Other(format!(
                "[capabilities].default_preset {:?} not found",
                self.default_preset
            )));
        }
        Ok(())
    }

    pub fn resolve(&self, name: &str) -> Option<ResolvedPreset> {
        let name = name.trim();
        if name.is_empty() {
            return None;
        }
        self.presets
            .iter()
            .find(|p| p.name == name)
            .map(ResolvedPreset::from_config)
    }

    /// 解析 CreateRun 请求的 preset：显式 > default_preset > None。
    pub fn resolve_for_run(&self, requested: Option<&str>) -> Option<ResolvedPreset> {
        if let Some(r) = requested.filter(|s| !s.trim().is_empty()) {
            return self.resolve(r);
        }
        if self.default_preset.is_empty() {
            None
        } else {
            self.resolve(&self.default_preset)
        }
    }
}

/// Run 开始时固定的 preset 快照（已编译 glob）。
#[derive(Debug, Clone)]
pub struct ResolvedPreset {
    pub name: String,
    tools_allow: Vec<ToolPattern>,
    tools_deny: Vec<ToolPattern>,
    pub skills_allow: Vec<ToolPattern>,
    pub skills_deny: Vec<ToolPattern>,
    pub approval_mode: Option<String>,
    pub model_profile: Option<String>,
    pub loop_backend: Option<String>,
    pub tool_providers: Vec<String>,
}

impl ResolvedPreset {
    pub fn from_config(p: &CapabilityPreset) -> Self {
        Self {
            name: p.name.clone(),
            tools_allow: p.tools_allow.iter().map(|s| ToolPattern::new(s)).collect(),
            tools_deny: p.tools_deny.iter().map(|s| ToolPattern::new(s)).collect(),
            skills_allow: p.skills_allow.iter().map(|s| ToolPattern::new(s)).collect(),
            skills_deny: p.skills_deny.iter().map(|s| ToolPattern::new(s)).collect(),
            approval_mode: if p.approval_mode.is_empty() {
                None
            } else {
                Some(p.approval_mode.clone())
            },
            model_profile: if p.model_profile.is_empty() {
                None
            } else {
                Some(p.model_profile.clone())
            },
            loop_backend: if p.loop_backend.is_empty() {
                None
            } else {
                Some(p.loop_backend.clone())
            },
            tool_providers: p.tool_providers.clone(),
        }
    }

    pub fn tool_allowed(&self, tool_name: &str) -> Option<&'static str> {
        if !self.tools_allow.is_empty() && !self.tools_allow.iter().any(|p| p.matches(tool_name)) {
            return Some("preset:tools_allow");
        }
        if self.tools_deny.iter().any(|p| p.matches(tool_name)) {
            return Some("preset:tools_deny");
        }
        None
    }

    pub fn skill_allowed(&self, skill_name: &str) -> bool {
        if !self.skills_allow.is_empty() && !self.skills_allow.iter().any(|p| p.matches(skill_name))
        {
            return false;
        }
        !self.skills_deny.iter().any(|p| p.matches(skill_name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_matches_tool_names() {
        let p = ToolPattern::new("mcp:github:*");
        assert!(p.matches("mcp:github:search"));
        assert!(!p.matches("mcp:gitlab:search"));
        let all = ToolPattern::new("builtin:*");
        assert!(all.matches("builtin:read_file"));
    }

    #[test]
    fn preset_tool_gate() {
        let preset = ResolvedPreset::from_config(&CapabilityPreset {
            name: "safe".into(),
            tools_allow: vec!["builtin:read_*".into(), "mcp:*".into()],
            tools_deny: vec!["mcp:*:delete_*".into()],
            ..Default::default()
        });
        assert_eq!(
            preset.tool_allowed("builtin:write_file"),
            Some("preset:tools_allow")
        );
        assert!(preset.tool_allowed("builtin:read_file").is_none());
        assert_eq!(
            preset.tool_allowed("mcp:x:delete_all"),
            Some("preset:tools_deny")
        );
    }
}
