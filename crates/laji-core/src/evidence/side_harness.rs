//! Harness labels for Side spill / `read_tool_artifact` (UI primary token).

use serde_json::Value;

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn mcp_local_tool(tool_name: &str) -> Option<&str> {
    if !tool_name.starts_with("mcp:") {
        return None;
    }
    let rest = tool_name.strip_prefix("mcp:")?;
    let (_, tool) = rest.rsplit_once(':')?;
    if tool.is_empty() {
        None
    } else {
        Some(tool)
    }
}

fn pick_entity_or_query(args: &Value) -> Option<String> {
    let obj = args.as_object()?;
    for key in ["entity", "query"] {
        let v = obj.get(key)?;
        let s = v.as_str()?.trim();
        if !s.is_empty() {
            return Some(truncate_chars(s, 48));
        }
    }
    None
}

/// Primary name segment for 「{name}查询返回」; `None` when not an MCP tool.
pub fn side_harness_origin_label(tool_name: &str, arguments_json: &str) -> Option<String> {
    if !tool_name.starts_with("mcp:") {
        return None;
    }
    let args: Value = serde_json::from_str(arguments_json).unwrap_or(Value::Null);
    if let Some(hint) = pick_entity_or_query(&args) {
        return Some(hint);
    }
    mcp_local_tool(tool_name).map(str::to_string)
}

const SPILL_ARTIFACT_LINE: &str = "artifact: ";

pub fn spill_total_bytes_from_reference(output: &str) -> Option<u32> {
    let lower = output.to_ascii_lowercase();
    let marker = "side output persisted:";
    let start = lower.find(marker)? + marker.len();
    let rest = output.get(start..)?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

pub fn spill_artifact_rel_path_from_reference(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(SPILL_ARTIFACT_LINE) {
            let path = rest.trim();
            if !path.is_empty() {
                return Some(path.to_string());
            }
        }
    }
    None
}

pub fn read_tool_artifact_path_from_args(arguments_json: &str) -> Option<String> {
    let args: Value = serde_json::from_str(arguments_json).ok()?;
    let path = args.get("path")?.as_str()?.trim();
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

/// Spill artifact `{session}/{call_id}.json`（或 legacy `.txt`）→ spill `call_id`。
pub fn spill_call_id_from_artifact_rel_path(rel: &str) -> Option<String> {
    let name = rel.rsplit('/').next()?;
    let name = name
        .strip_suffix(".json")
        .or_else(|| name.strip_suffix(".txt"))?;
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_label_prefers_entity() {
        let label = side_harness_origin_label(
            "mcp:recloud:da_list_objects",
            r#"{"entity":"案例","PageIndex":1}"#,
        );
        assert_eq!(label.as_deref(), Some("案例"));
    }

    #[test]
    fn origin_label_falls_back_to_mcp_tool() {
        let label = side_harness_origin_label("mcp:recloud:da_list_objects", r#"{"PageIndex":1}"#);
        assert_eq!(label.as_deref(), Some("da_list_objects"));
    }

    #[test]
    fn spill_call_id_from_path() {
        assert_eq!(
            spill_call_id_from_artifact_rel_path(".laji/tool-results/sess/call-9.json").as_deref(),
            Some("call-9")
        );
        assert_eq!(
            spill_call_id_from_artifact_rel_path(".laji/tool-results/sess/call-9.txt").as_deref(),
            Some("call-9")
        );
    }
}
