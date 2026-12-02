//! 专家能力面合成：tools ∩、MCP 白名单、skills 过滤。

use crate::manifest::{ExpertListField, ExpertManifestSnapshot, ExpertSkillFilter};

/// 父 Run 侧输入（子 agent spawn 或主 Run CreateRun 的 MCP 白名单）。
#[derive(Debug, Clone, Default)]
pub struct ParentExpertContext {
    /// CreateRun / 父 Run 的 `mcp_servers`；**空 vec** = 「全部已连接 MCP」语义（见 `filter_by_mcp_servers`）。
    pub mcp_servers: Vec<String>,
}

/// 合成后的专家能力；主 Run 与子 Run 共用。
#[derive(Debug, Clone, Default)]
pub struct ResolvedExpertCapabilities {
    /// 非空时与 `resolve_run_tools` 结果求交；`None` = 不额外收窄。
    pub tool_allowlist: Option<Vec<String>>,
    /// 传给 `resolve_run_tools` 的 MCP server 名列表（空且未 disable = 全部 MCP）。
    pub mcp_servers: Vec<String>,
    /// 专家显式 `mcp_servers: []` — 剥离全部 `mcp:*` 工具。
    pub mcp_disabled: bool,
    pub skill_filter: ExpertSkillFilter,
    /// 来自专家 frontmatter；spawn 显式 preset/model 由 runtime 覆盖。
    pub model_profile: Option<String>,
    pub preset_name: Option<String>,
}

/// 从专家包 + 父上下文合成能力面（无 IO）。
pub fn resolve_expert_capabilities(
    manifest: &ExpertManifestSnapshot,
    parent: &ParentExpertContext,
) -> ResolvedExpertCapabilities {
    let tool_allowlist = if manifest.tools.is_empty() {
        None
    } else {
        Some(normalize_expert_tool_allowlist(&manifest.tools))
    };

    let (mcp_servers, mcp_disabled) =
        resolve_mcp_servers(&manifest.mcp_servers, &parent.mcp_servers);
    let skill_filter = resolve_skill_filter(&manifest.skills);

    let model_profile = manifest
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let preset_name = manifest
        .preset
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    ResolvedExpertCapabilities {
        tool_allowlist,
        mcp_servers,
        mcp_disabled,
        skill_filter,
        model_profile,
        preset_name,
    }
}

/// 专家声明了非空 MCP 但与父/已连接求交为空时返回说明（默认 warn 路径）。
pub fn validate_resolved_mcp(
    manifest: &ExpertManifestSnapshot,
    caps: &ResolvedExpertCapabilities,
) -> Option<String> {
    if caps.mcp_disabled {
        return None;
    }
    let ExpertListField::Set(expert_list) = &manifest.mcp_servers else {
        return None;
    };
    if expert_list.is_empty() {
        return None;
    }
    if caps.mcp_servers.is_empty() {
        Some(format!(
            "expert `{}` lists mcp_servers {:?} but none intersect parent/connected servers",
            manifest.id, expert_list
        ))
    } else {
        None
    }
}

/// Hub metadata may use short names (`read_file`); registry wire names are `builtin:*`.
fn normalize_expert_tool_allowlist(tools: &[String]) -> Vec<String> {
    tools
        .iter()
        .map(|s| {
            let t = s.trim();
            if t.is_empty() {
                return String::new();
            }
            if t.contains(':') {
                t.to_string()
            } else {
                format!("builtin:{t}")
            }
        })
        .filter(|s| !s.is_empty())
        .collect()
}

fn resolve_mcp_servers(field: &ExpertListField, parent: &[String]) -> (Vec<String>, bool) {
    match field {
        ExpertListField::Omit => (parent.to_vec(), false),
        ExpertListField::Set(list) if list.is_empty() => (Vec::new(), true),
        ExpertListField::Set(expert_list) => {
            if parent.is_empty() {
                (expert_list.clone(), false)
            } else {
                let out: Vec<String> = expert_list
                    .iter()
                    .filter(|s| parent.iter().any(|p| p == *s))
                    .cloned()
                    .collect();
                (out, false)
            }
        }
    }
}

fn resolve_skill_filter(field: &ExpertListField) -> ExpertSkillFilter {
    match field {
        ExpertListField::Omit => ExpertSkillFilter::Inherit,
        ExpertListField::Set(list) if list.is_empty() => ExpertSkillFilter::DenyAll,
        ExpertListField::Set(list) => ExpertSkillFilter::Allowlist(list.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(
        mcp: ExpertListField,
        skills: ExpertListField,
        tools: &[&str],
    ) -> ExpertManifestSnapshot {
        ExpertManifestSnapshot {
            id: "reviewer".into(),
            name: "Reviewer".into(),
            description: "Review".into(),
            when: vec!["code review".into()],
            not_when: vec!["off-repo trivia".into()],
            body: "body".into(),
            preset: None,
            model: Some("cheap".into()),
            tools: tools.iter().map(|s| s.to_string()).collect(),
            mcp_servers: mcp,
            skills,
        }
    }

    #[test]
    fn mcp_inherit_parent() {
        let caps = resolve_expert_capabilities(
            &snap(ExpertListField::Omit, ExpertListField::Omit, &[]),
            &ParentExpertContext {
                mcp_servers: vec!["github".into()],
            },
        );
        assert!(!caps.mcp_disabled);
        assert_eq!(caps.mcp_servers, vec!["github"]);
    }

    #[test]
    fn mcp_explicit_empty_disables() {
        let caps = resolve_expert_capabilities(
            &snap(ExpertListField::Set(vec![]), ExpertListField::Omit, &[]),
            &ParentExpertContext {
                mcp_servers: vec!["github".into()],
            },
        );
        assert!(caps.mcp_disabled);
    }

    #[test]
    fn mcp_intersect_with_parent() {
        let caps = resolve_expert_capabilities(
            &snap(
                ExpertListField::Set(vec!["github".into(), "slack".into()]),
                ExpertListField::Omit,
                &[],
            ),
            &ParentExpertContext {
                mcp_servers: vec!["github".into()],
            },
        );
        assert_eq!(caps.mcp_servers, vec!["github"]);
    }

    #[test]
    fn tools_nonempty_becomes_allowlist() {
        let caps = resolve_expert_capabilities(
            &snap(
                ExpertListField::Omit,
                ExpertListField::Omit,
                &["builtin:grep"],
            ),
            &ParentExpertContext::default(),
        );
        assert_eq!(caps.tool_allowlist, Some(vec!["builtin:grep".to_string()]));
    }

    #[test]
    fn tools_short_names_normalized_to_builtin() {
        let caps = resolve_expert_capabilities(
            &snap(
                ExpertListField::Omit,
                ExpertListField::Omit,
                &["read_file", "grep"],
            ),
            &ParentExpertContext::default(),
        );
        assert_eq!(
            caps.tool_allowlist,
            Some(vec![
                "builtin:read_file".to_string(),
                "builtin:grep".to_string()
            ])
        );
    }

    #[test]
    fn skills_empty_is_deny_all() {
        let caps = resolve_expert_capabilities(
            &snap(ExpertListField::Omit, ExpertListField::Set(vec![]), &[]),
            &ParentExpertContext::default(),
        );
        assert_eq!(caps.skill_filter, ExpertSkillFilter::DenyAll);
    }
}
