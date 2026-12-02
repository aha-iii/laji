//! Compaction 豁免：热区 tool result、skill pack read 不 extractive/prune。

use std::collections::HashMap;

use laji_core::{skip_extractive_read, skip_prune_for_tool, ChatMessage, Role};

use super::stale_read;

const READ_FILE: &str = "builtin:read_file";

/// `call_id` → normalized read path（仅 `builtin:read_file`）。
pub fn read_call_paths(messages: &[ChatMessage]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for m in messages {
        if m.role != Role::Assistant {
            continue;
        }
        let Some(tcs) = &m.tool_calls else {
            continue;
        };
        for tc in tcs {
            if tc.name != READ_FILE {
                continue;
            }
            if let Some(path) = read_path(&tc.arguments_json) {
                out.insert(tc.id.clone(), path);
            }
        }
    }
    out
}

/// 最近 `keep_recent_turns` 个 assistant 轮起始下标；无 plan 时不豁免热区。
pub fn hot_zone_cut(messages: &[ChatMessage], keep_recent_turns: usize) -> Option<usize> {
    stale_read::plan::plan(messages, keep_recent_turns).map(|p| p.cut)
}

/// skill 包内 read：`…/.laji/skills/{name}/SKILL.md` 或 `…/references/…`。
pub fn is_skill_pack_read_path(path: &str) -> bool {
    let norm = path.replace('\\', "/");
    if norm.contains("/references/") {
        let before = norm.split("/references/").next().unwrap_or("");
        return skill_dir_segment(before).is_some();
    }
    skill_name_from_skill_md(&norm).is_some()
}

fn skill_name_from_skill_md(norm: &str) -> Option<String> {
    if !norm.ends_with("/SKILL.md") && !norm.ends_with("/skill.md") {
        return None;
    }
    skill_name_before_suffix(norm, "/SKILL.md")
        .or_else(|| skill_name_before_suffix(norm, "/skill.md"))
}

fn skill_name_before_suffix(norm: &str, suffix: &str) -> Option<String> {
    let base = norm.strip_suffix(suffix)?;
    let (_, name) = skill_dir_tail(base)?;
    Some(name)
}

fn skill_dir_segment(prefix: &str) -> Option<String> {
    skill_dir_tail(prefix).map(|(_, name)| name)
}

fn skill_dir_tail(path: &str) -> Option<(&str, String)> {
    let lower = path.to_ascii_lowercase();
    const MARKERS: [&str; 2] = ["/.laji/skills/", "/skills/"];
    for marker in MARKERS {
        let Some(idx) = lower.find(marker) else {
            continue;
        };
        let name_start = idx + marker.len();
        let name = path.get(name_start..)?.split('/').next()?;
        if is_valid_skill_name(name) {
            return Some((
                &path[..name_start.saturating_sub(1)],
                name.to_ascii_lowercase(),
            ));
        }
    }
    const PREFIXES: [&str; 2] = [".laji/skills/", "skills/"];
    for prefix in PREFIXES {
        if lower.starts_with(prefix) {
            let name = path.get(prefix.len()..)?.split('/').next()?;
            if is_valid_skill_name(name) {
                return Some(("", name.to_ascii_lowercase()));
            }
        }
    }
    None
}

fn is_valid_skill_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

pub fn should_skip_extractive(
    msg_index: usize,
    call_id: Option<&str>,
    tool_name: Option<&str>,
    paths: &HashMap<String, String>,
    hot_cut: Option<usize>,
) -> bool {
    if hot_cut.is_some_and(|cut| msg_index >= cut) {
        return true;
    }
    if tool_name.is_some_and(skip_extractive_read) {
        return true;
    }
    if let Some(cid) = call_id {
        if paths.contains_key(cid) {
            return true;
        }
        if paths.get(cid).is_some_and(|p| is_skill_pack_read_path(p)) {
            return true;
        }
    }
    false
}

/// `call_id` → 工具名。
pub fn tool_call_names(messages: &[ChatMessage]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for m in messages {
        if m.role != Role::Assistant {
            continue;
        }
        let Some(tcs) = &m.tool_calls else {
            continue;
        };
        for tc in tcs {
            out.insert(tc.id.clone(), tc.name.clone());
        }
    }
    out
}

pub fn should_skip_prune(
    msg_index: usize,
    tool_name: Option<&str>,
    hot_cut: Option<usize>,
) -> bool {
    if hot_cut.is_some_and(|cut| msg_index >= cut) {
        return true;
    }
    tool_name.is_some_and(skip_prune_for_tool)
}

fn read_path(arguments_json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(arguments_json).ok()?;
    let path = v.get("path")?.as_str()?.trim();
    if path.is_empty() {
        return None;
    }
    Some(path.replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_skill_entry_and_reference_paths() {
        assert!(is_skill_pack_read_path(".laji/skills/foo-bar/SKILL.md"));
        assert!(is_skill_pack_read_path(
            ".laji/skills/foo-bar/references/custom-api.md"
        ));
        assert!(!is_skill_pack_read_path("src/main.rs"));
    }
}
