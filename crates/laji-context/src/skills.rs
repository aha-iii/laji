//! L0 技能发现与摘要注入。
//!
//! 仅 `{workspace}/.laji/skills/*/SKILL.md`（与 Cursor `.cursor/skills` 无关）。
//!
//! 启用/禁用由 `skills-registry.json` 的 `overrides` 控制；默认启用。
//! 注入内容为技能目录（name + description），正文由 Agent 按需 Read 加载。

use std::path::{Path, PathBuf};

/// 一段已发现的技能元数据。
#[derive(Debug, Clone)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub source: PathBuf,
    pub scope: SkillScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillScope {
    Workspace,
    Global,
    Builtin,
}

/// 收集所有生效技能（已过滤 disabled）。
///
/// 来源三处：工作区 `<ws>/.laji/skills`、全局 `<config_dir>/skills` 与客户端内置隐藏
/// `<config_dir>/builtin-skills`。同名技能优先级：`Workspace > Global > Builtin`。
pub fn discover_skills(workspace: &Path) -> Vec<SkillEntry> {
    let builtin_dir = laji_core::builtin_laji_skills_dir();
    let builtin = crate::builtin_skills::sync_builtin_skills(&builtin_dir).then_some(builtin_dir);
    discover_skills_with_builtin_in(
        workspace,
        Some(&laji_core::global_laji_skills_dir()),
        builtin.as_deref(),
    )
}

#[cfg(test)]
fn discover_skills_in(workspace: &Path, global_dir: Option<&Path>) -> Vec<SkillEntry> {
    discover_skills_with_builtin_in(workspace, global_dir, None)
}

fn discover_skills_with_builtin_in(
    workspace: &Path,
    global_dir: Option<&Path>,
    builtin_dir: Option<&Path>,
) -> Vec<SkillEntry> {
    let overrides = load_registry_overrides();
    let mut out = Vec::new();
    let ws_dir = laji_core::workspace_laji_skills_dir(workspace);
    out.extend(scan_skills_dir(&ws_dir, SkillScope::Workspace, &overrides));
    let mut seen: std::collections::HashSet<String> =
        out.iter().map(|e| e.name.clone()).collect();
    if let Some(gdir) = global_dir {
        if gdir != ws_dir.as_path() {
            for entry in scan_skills_dir(gdir, SkillScope::Global, &overrides) {
                if seen.insert(entry.name.clone()) {
                    out.push(entry);
                }
            }
        }
    }
    if let Some(bdir) = builtin_dir {
        if bdir != ws_dir.as_path() && global_dir != Some(bdir) {
            for entry in scan_skills_dir(bdir, SkillScope::Builtin, &overrides) {
                if seen.insert(entry.name.clone()) {
                    out.push(entry);
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// 仅格式化客户端内置隐藏技能（用于 Lazy 模式下不注入用户可插拔技能时兜底注入）。
pub fn load_builtin_skills_catalog(max_chars: usize) -> Option<String> {
    let builtin_dir = laji_core::builtin_laji_skills_dir();
    if !crate::builtin_skills::sync_builtin_skills(&builtin_dir) {
        return None;
    }
    let overrides = load_registry_overrides();
    let mut entries = scan_skills_dir(&builtin_dir, SkillScope::Builtin, &overrides);
    if entries.is_empty() {
        return None;
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    format_skills_catalog(entries, Vec::new(), max_chars)
}

/// 格式化为 system prompt 的 `# Available skills` 段；无技能返回 None。
pub fn load_skills_catalog(
    workspace: &Path,
    max_chars: usize,
    preset: Option<&laji_core::ResolvedPreset>,
    active_skills: Option<&[String]>,
) -> Option<String> {
    let builtin_dir = laji_core::builtin_laji_skills_dir();
    let builtin = crate::builtin_skills::sync_builtin_skills(&builtin_dir).then_some(builtin_dir);
    load_skills_catalog_with_builtin_in(
        workspace,
        Some(&laji_core::global_laji_skills_dir()),
        builtin.as_deref(),
        max_chars,
        preset,
        active_skills,
    )
}

#[cfg(test)]
fn load_skills_catalog_in(
    workspace: &Path,
    global_dir: Option<&Path>,
    max_chars: usize,
    preset: Option<&laji_core::ResolvedPreset>,
    active_skills: Option<&[String]>,
) -> Option<String> {
    load_skills_catalog_with_builtin_in(
        workspace,
        global_dir,
        None,
        max_chars,
        preset,
        active_skills,
    )
}

fn load_skills_catalog_with_builtin_in(
    workspace: &Path,
    global_dir: Option<&Path>,
    builtin_dir: Option<&Path>,
    max_chars: usize,
    preset: Option<&laji_core::ResolvedPreset>,
    active_skills: Option<&[String]>,
) -> Option<String> {
    let explicit: Vec<String> = active_skills
        .filter(|names| !names.is_empty())
        .map(<[String]>::to_vec)
        .unwrap_or_default();
    let discovered = discover_skills_with_builtin_in(workspace, global_dir, builtin_dir);
    // 被点名但本次发现里根本没有（工作区没装、全局目录也没有）：在 prompt 里说明，
    // 否则用户的勾选会静默消失。门控（preset / 专家名单）不在此列 —— 它们照旧过滤。
    let missing: Vec<String> = explicit
        .iter()
        .filter(|n| !discovered.iter().any(|e| &e.name == *n))
        .cloned()
        .collect();
    let mut entries = discovered;
    if let Some(p) = preset {
        entries.retain(|e| p.skill_allowed(&e.name));
    }
    if !explicit.is_empty() {
        // 客户端内置技能不受「手动挂载筛选」误伤，始终保留。
        entries.retain(|e| e.scope == SkillScope::Builtin || explicit.iter().any(|n| n == &e.name));
        // The catalog stops at its budget. Keep the alphabetical order within each
        // group so changing the order of the same selections keeps the prefix stable.
        entries.sort_by_key(|e| !explicit.contains(&e.name));
    }
    if entries.is_empty() && missing.is_empty() {
        return None;
    }
    format_skills_catalog(entries, missing, max_chars)
}

fn format_skills_catalog(
    entries: Vec<SkillEntry>,
    missing: Vec<String>,
    max_chars: usize,
) -> Option<String> {
    if entries.is_empty() && missing.is_empty() {
        return None;
    }
    let mut out = String::from(
        "The following skills are available. When a skill applies, read its short SKILL.md entry, then read only the needed files under references/ with read_file or grep; never use shell/cat/sed to read skill files.\n\n",
    );
    let mut remaining = max_chars.saturating_sub(out.len());
    for e in entries {
        let line = format!(
            "- **{}** ({}): {}\n  Path: `{}`\n",
            e.name,
            scope_label(e.scope),
            e.description.trim(),
            e.source.display()
        );
        if line.len() > remaining {
            out.push_str("\n<!-- further skills omitted: context budget exhausted -->\n");
            break;
        }
        remaining -= line.len();
        out.push_str(&line);
    }
    // 勾选了但磁盘上找不到：也要告诉模型，而不是静默忽略这次选择。
    for name in missing {
        let line = format!(
            "- **{name}** (selected, not found): the user selected this skill but no `SKILL.md` is installed for it under the workspace `.laji/skills/` or the global skills dir. Tell the user it is missing instead of ignoring the selection.\n"
        );
        if line.len() > remaining {
            out.push_str("\n<!-- further skills omitted: context budget exhausted -->\n");
            break;
        }
        remaining -= line.len();
        out.push_str(&line);
    }
    Some(out.trim_end().to_string())
}

fn scope_label(scope: SkillScope) -> &'static str {
    match scope {
        SkillScope::Workspace => "workspace",
        SkillScope::Global => "global",
        SkillScope::Builtin => "builtin",
    }
}

fn scan_skills_dir(
    dir: &Path,
    scope: SkillScope,
    overrides: &RegistryOverrides,
) -> Vec<SkillEntry> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let skill_dir = entry.path();
        if !skill_dir.is_dir() {
            continue;
        }
        let skill_path = skill_dir.join("SKILL.md");
        if !skill_path.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&skill_path) else {
            continue;
        };
        let (front, _) = split_front_matter(&raw);
        let name = parse_front_field(front, "name").unwrap_or_else(|| {
            skill_dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("unknown")
                .to_string()
        });
        let key = format!("{}:{}", scope_key(scope), name);
        if overrides.disabled.get(&key).copied().unwrap_or(false) {
            continue;
        }
        let description = parse_front_field(front, "description").unwrap_or_default();
        if description.trim().is_empty() {
            continue;
        }
        out.push(SkillEntry {
            name,
            description,
            source: skill_path,
            scope,
        });
    }
    out
}

fn scope_key(scope: SkillScope) -> &'static str {
    match scope {
        SkillScope::Workspace => "workspace",
        SkillScope::Global => "global",
        SkillScope::Builtin => "builtin",
    }
}

struct RegistryOverrides {
    disabled: std::collections::HashMap<String, bool>,
}

fn load_registry_overrides() -> RegistryOverrides {
    let path = laji_core::config_dir().join("skills-registry.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return RegistryOverrides {
            disabled: std::collections::HashMap::new(),
        };
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return RegistryOverrides {
            disabled: std::collections::HashMap::new(),
        };
    };
    let mut disabled = std::collections::HashMap::new();
    if let Some(obj) = v.get("overrides").and_then(|o| o.as_object()) {
        for (key, val) in obj {
            if val.get("enabled").and_then(|e| e.as_bool()) == Some(false) {
                disabled.insert(key.clone(), true);
            }
        }
    }
    RegistryOverrides { disabled }
}

fn split_front_matter(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        return ("", trimmed);
    };
    let rest = rest
        .strip_prefix('\n')
        .or_else(|| rest.strip_prefix("\r\n"));
    let Some(rest) = rest else {
        return ("", trimmed);
    };
    let Some(end) = rest.find("\n---") else {
        return ("", trimmed);
    };
    let front = &rest[..end];
    let body = &rest[end + 4..];
    (front, body)
}

fn parse_front_field(front: &str, field: &str) -> Option<String> {
    let prefix = format!("{field}:");
    let mut lines = front.lines().peekable();
    while let Some(line) = lines.next() {
        let trimmed = line.trim();
        if !trimmed.starts_with(&prefix) {
            continue;
        }
        let rest = trimmed[prefix.len()..].trim();
        if rest == ">-" || rest == ">" || rest == "|" || rest == ">- " {
            let mut parts = Vec::new();
            while let Some(next) = lines.peek() {
                if !next.starts_with(' ') && !next.starts_with('\t') {
                    break;
                }
                parts.push(lines.next()?.trim());
            }
            return Some(parts.join(" "));
        }
        return Some(rest.to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_workspace_skill() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".laji/skills/demo-skill");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: demo-skill\ndescription: A test skill\n---\n\n# Demo\n",
        )
        .unwrap();
        let entries = discover_skills_in(tmp.path(), None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "demo-skill");
    }

    #[test]
    fn ignores_cursor_skills_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".cursor/skills/cursor-only");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: cursor-only\ndescription: x\n---\n",
        )
        .unwrap();
        assert!(discover_skills_in(tmp.path(), None).is_empty());
    }

    #[test]
    fn catalog_respects_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".laji/skills/big");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            &format!("---\nname: big\ndescription: {}\n---\n", "x".repeat(500)),
        )
        .unwrap();
        let s = load_skills_catalog_in(tmp.path(), None, 200, None, None).unwrap();
        assert!(s.contains("omitted") || s.len() < 300);
    }

    #[test]
    fn discovers_global_skill_beside_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let global = tempfile::tempdir().unwrap();
        let dir = global.path().join("shared-tool");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: shared-tool\ndescription: from global\n---\n",
        )
        .unwrap();
        let entries = discover_skills_in(tmp.path(), Some(global.path()));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "shared-tool");
        assert!(matches!(entries[0].scope, SkillScope::Global));
    }

    #[test]
    fn workspace_skill_shadows_global_same_name() {
        let tmp = tempfile::tempdir().unwrap();
        let global = tempfile::tempdir().unwrap();
        let ws_dir = tmp.path().join(".laji/skills/dup-skill");
        std::fs::create_dir_all(&ws_dir).unwrap();
        std::fs::write(
            ws_dir.join("SKILL.md"),
            "---\nname: dup-skill\ndescription: ws\n---\n",
        )
        .unwrap();
        let g_dir = global.path().join("dup-skill");
        std::fs::create_dir_all(&g_dir).unwrap();
        std::fs::write(
            g_dir.join("SKILL.md"),
            "---\nname: dup-skill\ndescription: global\n---\n",
        )
        .unwrap();
        let entries = discover_skills_in(tmp.path(), Some(global.path()));
        assert_eq!(entries.len(), 1);
        assert!(matches!(entries[0].scope, SkillScope::Workspace));
        assert_eq!(entries[0].description, "ws");
    }

    /// 勾选的技能只装在全局目录（工作区 .laji/skills 不存在）时照样列进目录。
    #[test]
    fn selected_global_skill_is_listed_for_workspace_without_skills() {
        let ws = tempfile::tempdir().unwrap();
        let global = tempfile::tempdir().unwrap();
        let dir = global.path().join("writing-plans");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: writing-plans\ndescription: Plan first\n---\n",
        )
        .unwrap();

        let selected = vec!["writing-plans".to_string()];
        let s = load_skills_catalog_in(ws.path(), Some(global.path()), 4000, None, Some(&selected))
            .expect("catalog");
        assert!(s.contains("writing-plans"));
        assert!(s.contains("(global)"));
        assert!(s.contains(&dir.join("SKILL.md").display().to_string()));
    }

    /// 勾选了但工作区与全局目录都没有：不能静默消失，要在待注入文本里说明缺失。
    #[test]
    fn selected_skill_missing_on_disk_is_reported() {
        let ws = tempfile::tempdir().unwrap();
        let selected = vec!["ghost-skill".to_string()];
        let s =
            load_skills_catalog_in(ws.path(), None, 4000, None, Some(&selected)).expect("catalog");
        assert!(s.contains("ghost-skill"));
        assert!(s.contains("not found"));
    }

    /// 无勾选、无技能时仍然不产生空目录段。
    #[test]
    fn empty_catalog_is_none_without_selection() {
        let ws = tempfile::tempdir().unwrap();
        assert!(load_skills_catalog_in(ws.path(), None, 4000, None, None).is_none());
    }

    #[test]
    fn builtin_skills_sync_and_shadowing() {
        let ws = tempfile::tempdir().unwrap();
        let builtin = tempfile::tempdir().unwrap();
        assert!(crate::builtin_skills::sync_builtin_skills(builtin.path()));

        let entries = discover_skills_with_builtin_in(ws.path(), None, Some(builtin.path()));
        assert!(entries.iter().any(|e| e.name == "generative-ui" && e.scope == SkillScope::Builtin));
        assert!(entries.iter().any(|e| e.name == "architecture-visual" && e.scope == SkillScope::Builtin));
        assert!(entries.iter().any(|e| e.name == "grill-me" && e.scope == SkillScope::Builtin));

        // 同名工作区技能覆盖内置技能
        let ws_override = ws.path().join(".laji/skills/generative-ui");
        std::fs::create_dir_all(&ws_override).unwrap();
        std::fs::write(
            ws_override.join("SKILL.md"),
            "---\nname: generative-ui\ndescription: custom ws override\n---\n",
        )
        .unwrap();
        let shadowed = discover_skills_with_builtin_in(ws.path(), None, Some(builtin.path()));
        let gen_ui = shadowed.iter().find(|e| e.name == "generative-ui").unwrap();
        assert_eq!(gen_ui.scope, SkillScope::Workspace);
        assert_eq!(gen_ui.description, "custom ws override");

        // 显式选择其他技能时，内置技能依然保留
        let selected = vec!["other-skill".to_string()];
        let catalog = load_skills_catalog_with_builtin_in(
            ws.path(),
            None,
            Some(builtin.path()),
            8000,
            None,
            Some(&selected),
        )
        .unwrap();
        assert!(catalog.contains("architecture-visual"));
        assert!(catalog.contains("(builtin)"));
    }
}
