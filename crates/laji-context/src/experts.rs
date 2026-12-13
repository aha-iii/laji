//! Expert persona from plugin packs + user custom (`experts-registry.json` + `{config_dir}/experts/`).
//!
//! 能力面合成规则见 `laji-expert::resolve_expert_capabilities`；本模块负责发现、解析与 prompt 注入。

use crate::text::clip_chars;
use std::path::{Path, PathBuf};

use laji_core::config_dir;
use laji_core::AgentError;
use laji_core::ExpertSelection;
use laji_expert::{ExpertListField, ExpertManifestSnapshot};

/// 已安装专家 frontmatter + persona 正文。
#[derive(Debug, Clone)]
pub struct ExpertManifest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub when: Vec<String>,
    pub not_when: Vec<String>,
    pub source: PathBuf,
    pub body: String,
    /// front matter `kind`；`team` = 专家团包（body 是主理人 playbook，含花名册与路由）。
    pub kind: Option<String>,
    pub preset: Option<String>,
    pub model: Option<String>,
    /// 非空时与 Run 工具集求交；省略或空 = 不额外收窄。
    pub tools: Vec<String>,
    /// 省略 = 继承父 Run MCP；显式 `[]` = 子 Run 无 MCP（见 spec）。
    pub mcp_servers: ExpertListField,
    /// 省略 = 不额外过滤 skills；显式 `[]` = 不注入 skills catalog。
    pub skills: ExpertListField,
}

impl ExpertManifest {
    /// 专家团包（主理人 playbook）。前端是团队概念，daemon 侧靠 front matter `kind` 区分。
    pub fn is_team(&self) -> bool {
        matches!(self.kind.as_deref(), Some("team"))
    }

    /// 转为无 IO 快照，供 `laji-expert` 合成能力面。
    pub fn snapshot(&self) -> ExpertManifestSnapshot {
        ExpertManifestSnapshot {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            when: self.when.clone(),
            not_when: self.not_when.clone(),
            body: self.body.clone(),
            preset: self.preset.clone(),
            model: self.model.clone(),
            tools: self.tools.clone(),
            mcp_servers: self.mcp_servers.clone(),
            skills: self.skills.clone(),
        }
    }
}

pub fn load_expert_prompt(selection: &ExpertSelection, max_chars: usize) -> Option<String> {
    load_expert_prompt_in(&config_dir(), selection, max_chars)
}

fn load_expert_prompt_in(
    config: &Path,
    selection: &ExpertSelection,
    max_chars: usize,
) -> Option<String> {
    let persona = resolve_manifest(config, selection)?;
    let header = format!(
        "You are operating as the **{}** expert persona (id: `{}`). Follow the guidance below.\n\n",
        persona.name, persona.id
    );
    let remaining = max_chars.saturating_sub(header.len());
    let body = if persona.body.len() <= remaining {
        persona.body.clone()
    } else {
        clip_chars(&persona.body, remaining)
    };
    Some(format!("{header}{body}"))
}

pub fn load_expert_manifest(selection: &ExpertSelection) -> Option<ExpertManifest> {
    resolve_manifest(&config_dir(), selection)
}

/// `ExpertSelection::Id` 时必须存在；用于 CreateRun / subagent `agent` 参数 fail-closed。
pub fn require_expert_manifest(selection: &ExpertSelection) -> Result<ExpertManifest, AgentError> {
    match selection {
        ExpertSelection::Id(id) => find_expert_by_id(&config_dir(), id).ok_or_else(|| {
            AgentError::Other(format!(
                "unknown expert id `{id}` (install via hub or place under {{config}}/experts/)"
            ))
        }),
        ExpertSelection::Registry | ExpertSelection::Disabled | ExpertSelection::Ids(_) => Err(
            AgentError::Other("require_expert_manifest called without ExpertSelection::Id".into()),
        ),
    }
}

/// Back-compat: enabled expert catalog (registry mode).
pub fn load_active_expert(max_chars: usize) -> Option<String> {
    load_enabled_expert_catalog(max_chars, false)
}

/// Markdown catalog of user-enabled experts for the main agent (registry / empty CreateRun.expert).
pub fn load_enabled_expert_catalog(max_chars: usize, chat_surface_active: bool) -> Option<String> {
    load_enabled_expert_catalog_in(&config_dir(), max_chars, chat_surface_active)
}

fn load_enabled_expert_catalog_in(
    config: &Path,
    max_chars: usize,
    chat_surface_active: bool,
) -> Option<String> {
    let ids = read_enabled_expert_ids(config);
    let blocks = render_catalog_blocks(config, &ids)?;
    let preamble = expert_orchestration_preamble(chat_surface_active);
    let text = format!("{preamble}\n\n{blocks}");
    Some(clip_chars(&text, max_chars))
}

/// Prompt text for an explicit per-run id list (CreateRun `expert = "a,b"`).
///
/// **Team ids expand to their full lead playbook** (roster + routes), not a catalog summary:
/// the summary only carries the team id, so a team selected alongside other experts would lose
/// the member ids its lead needs for `builtin:subagent(agent: …)` — the team becomes unusable.
/// Plain experts keep the compact delegate-when catalog. Unknown ids are skipped.
pub fn load_expert_selection_for_ids(
    ids: &[String],
    max_chars: usize,
    chat_surface_active: bool,
) -> Option<String> {
    load_expert_selection_for_ids_in(&config_dir(), ids, max_chars, chat_surface_active)
}

fn load_expert_selection_for_ids_in(
    config: &Path,
    ids: &[String],
    max_chars: usize,
    chat_surface_active: bool,
) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let mut teams: Vec<ExpertManifest> = Vec::new();
    let mut plain: Vec<String> = Vec::new();
    for id in ids {
        match find_expert_by_id(config, id) {
            Some(m) if m.is_team() => teams.push(m),
            _ => plain.push(id.clone()),
        }
    }

    let mut parts: Vec<String> = Vec::new();
    for team in &teams {
        parts.push(render_team_playbook(team));
    }
    if !plain.is_empty() {
        if let Some(blocks) = render_catalog_blocks(config, &plain) {
            parts.push(blocks);
        }
    }
    // 全部是未知 id / 不可入 catalog 的专家时，不要只吐一段孤立的委托契约。
    if parts.is_empty() {
        return None;
    }
    let mut text = expert_orchestration_preamble(chat_surface_active);
    text.push_str("\n\n");
    text.push_str(&parts.join("\n\n"));
    Some(clip_chars(&text, max_chars))
}

/// 主理人 playbook：persona 正文自带花名册与路由表，成员文件在专家列表里是隐藏的。
fn render_team_playbook(m: &ExpertManifest) -> String {
    format!(
        "## Team: {} (`{}`)\n\nYou are this team's **lead**. Pick the route, then delegate each step to \
         the roster ids below via `builtin:subagent` with `agent: \"<member id>\"`. Members are hidden \
         from the expert list, so this roster is the only place their ids appear. You orchestrate and \
         report back to the user — do not do the members' work yourself.\n\n{}",
        m.name,
        m.id,
        m.body.trim()
    )
}

/// 每个专家的 `Delegate when` / `Do not delegate when` 清单（不含截断）。
fn render_catalog_blocks(config: &Path, ids: &[String]) -> Option<String> {
    let mut lines = Vec::new();
    let mut listed = 0usize;
    for id in ids {
        let Some(m) = find_expert_by_id(config, id) else {
            continue;
        };
        if !catalog_eligible(&m) {
            continue;
        }
        listed += 1;
        lines.push(format!("## {} ({})", m.id, m.name));
        let summary = if m.description.trim().is_empty() {
            m.name.clone()
        } else {
            m.description.trim().to_string()
        };
        lines.push(format!("- **Summary:** {summary}"));
        if !m.when.is_empty() {
            lines.push("- **Delegate when:**".to_string());
            for w in &m.when {
                lines.push(format!("  - {}", w.trim()));
            }
        }
        if !m.not_when.is_empty() {
            lines.push("- **Do not delegate when:**".to_string());
            for w in &m.not_when {
                lines.push(format!("  - {}", w.trim()));
            }
        }
        lines.push(String::new());
    }
    if listed == 0 {
        return None;
    }
    Some(lines.join("\n"))
}

/// 主 Agent 的委派契约：先判 `Delegate when`，再决定带不带 `agent` 调 `builtin:subagent`。
fn expert_orchestration_preamble(chat_surface_active: bool) -> String {
    let mut text = "You orchestrate; sub-agents execute. Set `agent` to an expert id **only** when \
                    **Delegate when** matches and **Do not delegate when** does not. If none match, call \
                    `builtin:subagent` **without** `agent` (use `kind: explore` for read-only / web research)."
        .to_string();
    if chat_surface_active {
        text.push_str(
            "\n\n**Chat surface:** experts run **only** via `builtin:subagent` / `builtin:async_subagent` with \
             `agent: \"<id>\"`. The child run receives that expert's full persona and mounted tools/MCP/skills. \
             Do not set `agent` for off-repo tasks (weather, news, tables) or just because the user said \"子 agent\".",
        );
    }
    text
}

fn catalog_eligible(m: &ExpertManifest) -> bool {
    !m.description.trim().is_empty() && !m.when.is_empty() && !m.not_when.is_empty()
}

fn resolve_manifest(config: &Path, selection: &ExpertSelection) -> Option<ExpertManifest> {
    match selection {
        ExpertSelection::Disabled => None,
        ExpertSelection::Registry => None,
        ExpertSelection::Ids(_) => None,
        ExpertSelection::Id(id) => find_expert_by_id(config, id),
    }
}

fn read_enabled_expert_ids(config: &Path) -> Vec<String> {
    let path = config.join("experts-registry.json");
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let v: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    if let Some(arr) = v.get("enabledIds").and_then(|x| x.as_array()) {
        return arr
            .iter()
            .filter_map(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    v.get("activeId")
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .into_iter()
        .collect()
}

fn find_expert_by_id(config: &Path, target: &str) -> Option<ExpertManifest> {
    let dir = config.join("experts");
    let entries = std::fs::read_dir(&dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        if let Some(p) = parse_expert_file(&path) {
            if p.id == target {
                return Some(p);
            }
        }
    }
    None
}

fn parse_expert_file(path: &PathBuf) -> Option<ExpertManifest> {
    let raw = std::fs::read_to_string(path).ok()?;
    let (front, body) = split_front_matter(&raw);
    let id = parse_yaml_line(front, "id")?;
    let name = parse_yaml_line(front, "name").unwrap_or_else(|| id.clone());
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    Some(ExpertManifest {
        id,
        name,
        description: parse_yaml_line(front, "description").unwrap_or_default(),
        when: parse_yaml_list_items(front, "when"),
        not_when: parse_yaml_list_items(front, "not_when"),
        source: path.clone(),
        body: body.to_string(),
        kind: parse_yaml_line(front, "kind"),
        preset: parse_yaml_line(front, "preset"),
        model: parse_yaml_line(front, "model"),
        tools: parse_yaml_list_items(front, "tools"),
        mcp_servers: parse_yaml_optional_list(front, "mcp_servers"),
        skills: parse_yaml_optional_list(front, "skills"),
    })
}

/// 列表项（键可省略；省略或空列表 = 空 vec，用于 `tools` 不收窄语义）。
fn parse_yaml_list_items(front: &str, key: &str) -> Vec<String> {
    match parse_yaml_optional_list(front, key) {
        ExpertListField::Omit => Vec::new(),
        ExpertListField::Set(v) => v,
    }
}

/// 区分 frontmatter 中「未声明」与「显式空列表」。
fn parse_yaml_optional_list(front: &str, key: &str) -> ExpertListField {
    let prefix = format!("{key}:");
    let mut out = Vec::new();
    let mut in_list = false;
    for line in front.lines() {
        let t = line.trim();
        if !in_list {
            if t == prefix || t.starts_with(&format!("{prefix} ")) {
                in_list = true;
            }
            continue;
        }
        if t.starts_with("- ") {
            out.push(t[2..].trim().to_string());
            continue;
        }
        if !t.is_empty() && !t.starts_with('#') {
            break;
        }
    }
    if in_list {
        ExpertListField::Set(out)
    } else {
        ExpertListField::Omit
    }
}

fn parse_yaml_line(front: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}:");
    front.lines().find_map(|l| {
        let t = l.trim();
        t.strip_prefix(&prefix).map(|v| v.trim().to_string())
    })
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

// 裁剪实现已收敛到 `crate::text`（唯一实现，字符口径 + 边界安全）。
// 曾在此处的私有副本因「判定用字节、切取用字符」出现过预算静默失效，勿再就地重写。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_enabled_expert_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("experts")).unwrap();
        std::fs::write(
            tmp.path().join("experts/com.test--coach.md"),
            "---\nid: coach\nname: Coach\ndescription: Coaching persona\nwhen:\n  - career coaching questions\nnot_when:\n  - code implementation tasks\npreset: read-only-probe\n---\nBe concise.",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("experts-registry.json"),
            r#"{"enabledIds":["coach"]}"#,
        )
        .unwrap();
        let text = load_enabled_expert_catalog_in(tmp.path(), 10_000, false).unwrap();
        assert!(text.contains("builtin:subagent"));
        assert!(text.contains("coach"));
        assert!(text.contains("Coaching persona"));
        assert!(text.contains("Delegate when"));
        assert!(text.contains("career coaching"));
        assert!(load_expert_prompt_in(tmp.path(), &ExpertSelection::Registry, 1000).is_none());
        let manifest = resolve_manifest(tmp.path(), &ExpertSelection::Id("coach".into())).unwrap();
        assert_eq!(manifest.preset.as_deref(), Some("read-only-probe"));
        assert!(matches!(manifest.mcp_servers, ExpertListField::Omit));
    }

    #[test]
    fn parses_mcp_and_skills_lists() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("experts")).unwrap();
        std::fs::write(
            tmp.path().join("experts/custom--pack.md"),
            "---\nid: pack\nname: Pack\ndescription: d\nmcp_servers:\n  - github\nskills:\n---\nBody.",
        )
        .unwrap();
        let m = find_expert_by_id(tmp.path(), "pack").unwrap();
        assert_eq!(m.mcp_servers, ExpertListField::Set(vec!["github".into()]));
        assert!(matches!(m.skills, ExpertListField::Set(v) if v.is_empty()));
    }

    #[test]
    fn explicit_id_and_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("experts")).unwrap();
        std::fs::write(
            tmp.path().join("experts/custom--reviewer.md"),
            "---\nid: reviewer\nname: Reviewer\n---\nReview only.",
        )
        .unwrap();
        assert!(load_expert_prompt_in(tmp.path(), &ExpertSelection::Disabled, 1000).is_none());
        let text =
            load_expert_prompt_in(tmp.path(), &ExpertSelection::Id("reviewer".into()), 1000).unwrap();
        assert!(text.contains("Reviewer"));
    }

    /// 团队与普通专家一起多选时，团队必须仍然拿到完整 playbook（含成员 id）。
    /// 回归的是：catalog 摘要只带团队自己的 id，主理人会因此不知道 `software-engineer` 这些成员存在。
    #[test]
    fn team_multi_select_keeps_full_playbook_and_plain_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("experts")).unwrap();
        std::fs::write(
            tmp.path().join("experts/custom--squad.md"),
            "---\nid: squad\nname: Squad\ndescription: team pack\nwhen:\n  - multi-module feature\nnot_when:\n  - one-line question\nkind: team\n---\n\
             # Squad lead\n\n| id | name |\n|---|---|\n| `squad-qa` | QA |\n| `squad-dev` | Dev |\n",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("experts/custom--reviewer.md"),
            "---\nid: reviewer\nname: Reviewer\ndescription: code review\nwhen:\n  - regression risk\nnot_when:\n  - greenfield design\n---\nReview only.",
        )
        .unwrap();

        let text = load_expert_selection_for_ids_in(
            tmp.path(),
            &["squad".to_string(), "reviewer".to_string()],
            10_000,
            false,
        )
        .unwrap();
        assert!(text.contains("Team: Squad (`squad`)"));
        assert!(
            text.contains("`squad-qa`"),
            "lead playbook must survive multi-select"
        );
        assert!(text.contains("squad-dev"));
        assert!(
            text.contains("code review"),
            "plain expert keeps its catalog block"
        );
        assert!(text.contains("Delegate when"));
        assert_eq!(text.matches("You orchestrate; sub-agents execute.").count(), 1);
        // 全员都是团队时也不能退化成只剩摘要。
        let team_only = load_expert_selection_for_ids_in(
            tmp.path(),
            &["squad".to_string()],
            10_000,
            false,
        )
        .unwrap();
        assert!(team_only.contains("`squad-dev`"));
        // 未知 id 仍然被跳过，不 panic。
        assert!(load_expert_selection_for_ids_in(tmp.path(), &["nope".to_string()], 10_000, false)
            .is_none());
    }
}
