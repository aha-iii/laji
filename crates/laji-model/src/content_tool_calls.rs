//! Ollama / 部分 OpenAI 兼容网关会把 tool call 写进 `content` 正文（JSON），
//! 而不是走 `delta.tool_calls`。由 [`OpenAiAdapter`] + [`ModelAdapterCaps::promote_content_tool_calls`]
//! 在流结束时把 JSON 提升为 [`ModelToolCall`]。

use laji_core::ModelToolCall;
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::names::WireNames;

static CONTENT_CALL_SEQ: AtomicUsize = AtomicUsize::new(0);

/// 当正文是（或仅包含）tool call JSON 时，返回 `(剩余正文, 解析出的调用)`。
/// 剩余正文通常为空；解析失败返回 `None`（不误伤普通 JSON 代码块回答）。
pub fn parse_content_tool_calls(
    text: &str,
    names: &WireNames,
) -> Option<(String, Vec<ModelToolCall>)> {
    // DeepSeek V3.2 在 tools 通道不可用时会把调用按内部 DSML 格式写进正文；
    // 优先识别（允许前后夹杂规划语），失败再走 JSON 路径。
    if let Some(parsed) = parse_dsml_tool_calls(text, names) {
        return Some(parsed);
    }
    let payload = extract_json_payload(text.trim())?;
    let calls = parse_tool_call_value(&payload, names)?;
    if calls.is_empty() {
        return None;
    }
    Some((String::new(), calls))
}

/// 解析正文中的 DeepSeek DSML 工具调用块；剩余正文（规划语等）原样保留。
fn parse_dsml_tool_calls(text: &str, names: &WireNames) -> Option<(String, Vec<ModelToolCall>)> {
    let invokes = laji_core::find_dsml_invokes(text);
    if invokes.is_empty() {
        return None;
    }
    let mut calls = Vec::new();
    for inv in invokes {
        if inv.name.trim().is_empty() {
            continue;
        }
        let mut args = serde_json::Map::new();
        for p in inv.params {
            let value = if p.is_string {
                serde_json::Value::String(p.value)
            } else {
                serde_json::from_str::<serde_json::Value>(p.value.trim())
                    .unwrap_or(serde_json::Value::String(p.value))
            };
            args.insert(p.name, value);
        }
        calls.push(ModelToolCall {
            id: format!(
                "call_dsml_{}",
                CONTENT_CALL_SEQ.fetch_add(1, Ordering::Relaxed)
            ),
            name: resolve_tool_name(&inv.name, names),
            arguments_json: serde_json::Value::Object(args).to_string(),
        });
    }
    if calls.is_empty() {
        return None;
    }
    Some((laji_core::strip_dsml_blocks(text), calls))
}

fn extract_json_payload(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let mut s = text.to_string();
    if let Some(inner) = strip_markdown_fence(&s) {
        s = inner.to_string();
    }
    if let Some(inner) = strip_xml_tool_call(&s) {
        s = inner.to_string();
    }
    let trimmed = s.trim();
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    // 严格 JSON 优先；Ollama 小模型在 Windows 路径上常输出非法 JSON，仍可能是 tool call。
    if serde_json::from_str::<Value>(trimmed).is_ok() || looks_like_tool_call_json(trimmed) {
        return Some(trimmed.to_string());
    }
    None
}

fn looks_like_tool_call_json(s: &str) -> bool {
    s.starts_with('{')
        && s.contains("\"name\"")
        && (s.contains("\"arguments\"") || s.contains("\"parameters\"") || s.contains("\"input\""))
}

fn strip_markdown_fence(s: &str) -> Option<&str> {
    let t = s.trim();
    let rest = t.strip_prefix("```")?;
    let rest = rest.trim_start_matches("json").trim_start();
    let end = rest.rfind("```")?;
    Some(rest[..end].trim())
}

fn strip_xml_tool_call(s: &str) -> Option<String> {
    let lower = s.to_ascii_lowercase();
    let start = lower.find("<tool_call>")?;
    let end = lower.rfind("</tool_call>")?;
    if end <= start {
        return None;
    }
    let inner_start = start + "<tool_call>".len();
    Some(s[inner_start..end].trim().to_string())
}

fn parse_tool_call_value(payload: &str, names: &WireNames) -> Option<Vec<ModelToolCall>> {
    if let Ok(v) = serde_json::from_str::<Value>(payload) {
        return value_to_tool_calls(&v, names);
    }
    parse_tool_call_loose(payload, names).map(|tc| vec![tc])
}

fn value_to_tool_calls(v: &Value, names: &WireNames) -> Option<Vec<ModelToolCall>> {
    match v {
        Value::Array(items) => {
            let mut out = Vec::new();
            for (i, item) in items.iter().enumerate() {
                let obj = item.as_object()?;
                if let Some(tc) = object_to_tool_call(obj, i, names) {
                    out.push(tc);
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        Value::Object(obj) => object_to_tool_call(obj, 0, names).map(|tc| vec![tc]),
        _ => None,
    }
}

/// 宽松解析：小模型在 `path` 等字段里常写出未转义的 `\`（Windows 路径），严格 JSON 会失败。
fn parse_tool_call_loose(payload: &str, names: &WireNames) -> Option<ModelToolCall> {
    let name_raw = extract_quoted_field(payload, "name")?;
    if name_raw.trim().is_empty() {
        return None;
    }
    let arguments_json = if let Some(args_raw) = extract_arguments_field(payload) {
        finalize_arguments_json(&args_raw).or_else(|| build_args_from_known_fields(payload))?
    } else {
        build_args_from_known_fields(payload)?
    };
    Some(ModelToolCall {
        id: format!(
            "call_content_{}",
            CONTENT_CALL_SEQ.fetch_add(1, Ordering::Relaxed)
        ),
        name: resolve_tool_name(&name_raw, names),
        arguments_json,
    })
}

fn build_args_from_known_fields(payload: &str) -> Option<String> {
    let mut args = serde_json::Map::new();
    for key in ["path", "content", "query", "command", "expression"] {
        if let Some(v) = extract_quoted_field(payload, key) {
            args.insert(key.into(), Value::String(v));
        }
    }
    if args.is_empty() {
        return None;
    }
    finalize_arguments_json(&serde_json::to_string(&args).ok()?)
}

fn extract_quoted_field(payload: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut search_from = 0;
    while let Some(key_pos) = payload[search_from..].find(&needle) {
        let abs = search_from + key_pos;
        let after_key = &payload[abs + needle.len()..];
        let Some(colon) = after_key.find(':') else {
            search_from = abs + needle.len();
            continue;
        };
        let rest = after_key[colon + 1..].trim_start();
        if let Some((value, _)) = read_json_string(rest, 0) {
            return Some(value);
        }
        search_from = abs + needle.len();
    }
    None
}

fn extract_arguments_field(payload: &str) -> Option<String> {
    for key in ["arguments", "parameters", "input"] {
        let needle = format!("\"{key}\"");
        let Some(key_pos) = payload.find(&needle) else {
            continue;
        };
        let after_key = &payload[key_pos + needle.len()..];
        let colon = after_key.find(':')?;
        let rest = after_key[colon + 1..].trim_start();
        if rest.starts_with('"') {
            let (inner, _) = read_json_string(rest, 0)?;
            return Some(inner);
        }
        if rest.starts_with('{') {
            let (obj, _) = read_json_object(rest, 0)?;
            return Some(obj);
        }
    }
    None
}

fn normalize_arguments_json(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some("{}".into());
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v.to_string());
    }
    if trimmed.starts_with('{') {
        if let Some(obj) = parse_loose_object(trimmed) {
            return serde_json::to_string(&obj).ok();
        }
        return build_args_from_known_fields(trimmed);
    }
    None
}

fn parse_loose_object(s: &str) -> Option<serde_json::Map<String, Value>> {
    let (body, _) = read_json_object(s, 0)?;
    let mut out = serde_json::Map::new();
    let mut i = 0;
    let bytes = body.as_bytes();
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b',') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let (key, next) = read_json_string(&body, i)?;
        i = next;
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b':') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let value = if bytes[i] == b'"' {
            let (v, next) = read_json_string(&body, i)?;
            i = next;
            Value::String(v)
        } else if bytes[i] == b'{' {
            let (nested, next) = read_json_object(&body, i)?;
            i = next;
            parse_loose_object(&nested).map(Value::Object)?
        } else {
            let end = body[i..]
                .find([',', '}'])
                .map(|p| i + p)
                .unwrap_or(body.len());
            let lit = body[i..end].trim();
            i = end;
            if lit == "true" {
                Value::Bool(true)
            } else if lit == "false" {
                Value::Bool(false)
            } else if let Ok(n) = lit.parse::<i64>() {
                Value::Number(n.into())
            } else {
                Value::String(lit.to_string())
            }
        };
        out.insert(key, value);
    }
    Some(out)
}

fn read_json_object(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    if start >= bytes.len() || bytes[start] != b'{' {
        return None;
    }
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escape = false;
    for (offset, &b) in bytes[start..].iter().enumerate() {
        if in_string {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    let end = start + offset + 1;
                    return Some((s[start..end].to_string(), end));
                }
            }
            _ => {}
        }
    }
    None
}

/// 读取 JSON 字符串；非法 `\x` 转义按字面反斜杠处理（兼容 Windows 路径）。
fn read_json_string(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    if start >= bytes.len() || bytes[start] != b'"' {
        return None;
    }
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((out, i + 1)),
            b'\\' if i + 1 < bytes.len() => {
                let next = bytes[i + 1];
                match next {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{8}'),
                    b'f' => out.push('\u{c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        if i + 5 < bytes.len() {
                            if let Ok(hex) = u16::from_str_radix(
                                std::str::from_utf8(&bytes[i + 2..i + 6]).ok()?,
                                16,
                            ) {
                                if let Some(ch) = char::from_u32(hex as u32) {
                                    out.push(ch);
                                    i += 6;
                                    continue;
                                }
                            }
                        }
                        out.push('\\');
                        out.push('u');
                        i += 2;
                        continue;
                    }
                    other => {
                        out.push('\\');
                        out.push(other as char);
                    }
                }
                i += 2;
            }
            b => {
                out.push(b as char);
                i += 1;
            }
        }
    }
    None
}

fn object_to_tool_call(
    obj: &serde_json::Map<String, Value>,
    _idx: usize,
    names: &WireNames,
) -> Option<ModelToolCall> {
    let name_raw = obj.get("name")?.as_str()?.trim();
    if name_raw.is_empty() {
        return None;
    }
    let args = obj
        .get("arguments")
        .or_else(|| obj.get("parameters"))
        .or_else(|| obj.get("input"))?;
    let arguments_json = finalize_arguments_json(&arguments_json_from_args(args))?;
    Some(ModelToolCall {
        // 不能拿数组下标当 id：同一会话每一轮的调用都从 0 起，会撞名。
        id: format!(
            "call_content_{}",
            CONTENT_CALL_SEQ.fetch_add(1, Ordering::Relaxed)
        ),
        name: resolve_tool_name(name_raw, names),
        arguments_json,
    })
}

fn arguments_json_from_args(args: &Value) -> String {
    if let Some(s) = args.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return "{}".to_string();
        }
        return t.to_string();
    }
    args.to_string()
}

/// 规范化 arguments：修复 Windows 路径 JSON + 小模型把 array/object 写成字符串（如 `hunks`）。
fn finalize_arguments_json(raw: &str) -> Option<String> {
    let normalized = normalize_arguments_json(raw)?;
    let mut v: Value = serde_json::from_str(&normalized).ok()?;
    coerce_embedded_json_values(&mut v);
    serde_json::to_string(&v).ok()
}

/// 小模型常把 `hunks: "[{...}]"` 写成字符串；工具 schema 需要 array/object。
fn coerce_embedded_json_values(v: &mut Value) {
    match v {
        Value::Object(map) => {
            for (_, val) in map.iter_mut() {
                if let Value::String(s) = val {
                    let t = s.trim();
                    if (t.starts_with('[') && t.ends_with(']'))
                        || (t.starts_with('{') && t.ends_with('}'))
                    {
                        if let Ok(parsed) = serde_json::from_str::<Value>(t) {
                            *val = parsed;
                            continue;
                        }
                    }
                }
                coerce_embedded_json_values(val);
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                coerce_embedded_json_values(item);
            }
        }
        _ => {}
    }
}

fn resolve_tool_name(raw: &str, names: &WireNames) -> String {
    let raw = laji_core::normalize_composer_wire_name(raw);
    if raw.is_empty() {
        return String::new();
    }
    let mapped = names.internal(raw);
    if names.has_internal(&mapped) {
        return mapped;
    }
    if names.has_internal(raw) {
        return raw.to_string();
    }
    if let Some(rest) = raw.strip_prefix("builtin__") {
        let candidate = format!("builtin:{rest}");
        if names.has_internal(&candidate) {
            return candidate;
        }
    }
    if let Some(rest) = raw.strip_prefix("builtin_") {
        let candidate = format!("builtin:{rest}");
        if names.has_internal(&candidate) {
            return candidate;
        }
    }
    // Ollama 小模型常省略 builtin: 前缀，只写 write_file / read_file。
    if !raw.contains(':') {
        let candidate = format!("builtin:{raw}");
        if names.has_internal(&candidate) {
            return candidate;
        }
    }
    mapped
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolDefinition;
    use laji_core::ToolKind;

    fn names() -> WireNames {
        WireNames::from_tools(&[
            ToolDefinition {
                name: "builtin:grep".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: ToolKind::ReadOnly,
            },
            ToolDefinition {
                name: "builtin:read_file".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: ToolKind::ReadOnly,
            },
            ToolDefinition {
                name: "builtin:write_file".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: ToolKind::Write,
            },
            ToolDefinition {
                name: "builtin:apply_patch".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: ToolKind::Write,
            },
        ])
    }

    /// 正文 JSON 路径的调用 id 不能按数组下标生成：同一会话每一轮都从 0 起，
    /// `call_content_0` 会和上一轮撞名，历史里 `role=tool` 配对会串。
    #[test]
    fn repeated_parses_get_distinct_ids() {
        let text = r#"{"name": "calculate", "arguments": {"expression": "1+1"}}"#;
        let (_, first) = parse_content_tool_calls(text, &names()).unwrap();
        let (_, second) = parse_content_tool_calls(text, &names()).unwrap();
        assert_ne!(first[0].id, second[0].id, "call ids must not repeat");
    }

    #[test]
    fn parses_single_object_with_arguments() {
        let text = r#"{"name": "calculate", "arguments": {"expression": "1+1"}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "calculate");
        assert_eq!(calls[0].arguments_json, r#"{"expression":"1+1"}"#);
    }

    #[test]
    fn maps_builtin_underscore_wire_to_internal() {
        let text = r#"{"name": "builtin_grep", "arguments": {"query": "foo", "k": 3}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:grep");
    }

    #[test]
    fn maps_double_underscore_wire_name() {
        let text = r#"{"name": "builtin__read_file", "arguments": {"path": "a.rs"}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:read_file");
    }

    #[test]
    fn maps_short_builtin_tool_name_without_prefix() {
        let text =
            r#"{"name": "write_file", "arguments": {"path": "a.rs", "content": "fn test() {}"}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:write_file");
    }

    #[test]
    fn rejects_plain_text() {
        assert!(parse_content_tool_calls("The answer is 2", &names()).is_none());
    }

    #[test]
    fn parses_markdown_wrapped_json() {
        let text =
            "```json\n{\"name\": \"builtin__read_file\", \"arguments\": {\"path\": \"x\"}}\n```";
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:read_file");
    }

    #[test]
    fn parses_loose_windows_path_in_arguments_object() {
        let text = r#"{"name": "write_file", "arguments": {"content": "fn t() {}", "path": "D:\workspace\waf\Nerve-waf\src\ai_incident.rs"}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:write_file");
        let args: serde_json::Value = serde_json::from_str(&calls[0].arguments_json).unwrap();
        assert_eq!(
            args.get("path").and_then(|v| v.as_str()),
            Some(r"D:\workspace\waf\Nerve-waf\src\ai_incident.rs")
        );
    }

    #[test]
    fn parses_nested_arguments_string_with_windows_path() {
        let text = r#"{"name": "write_file", "arguments": "{\"content\": \"void handle_ai_incident() {\\n\\n}\", \"path\": \"D:\\workspace\\waf\\Nerve-waf\\crates\\controlplane\\nerve-waf-controller\\src\\controlplane\\ai_incident.rs\"}"}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:write_file");
        let args: serde_json::Value = serde_json::from_str(&calls[0].arguments_json).unwrap();
        assert!(args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap()
            .contains("ai_incident.rs"));
    }

    #[test]
    fn coerces_hunks_json_string_for_apply_patch() {
        let text = r#"{"name": "builtin__apply_patch", "arguments": {"path": "a.rs", "hunks": "[{\"new\": \"\", \"old\": \"\", \"replace_all\": false}]"}}"#;
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:apply_patch");
        let args: serde_json::Value = serde_json::from_str(&calls[0].arguments_json).unwrap();
        assert!(args.get("hunks").unwrap().is_array());
    }

    const DSML_READ: &str = "<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"builtin__read_file\">\n<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">probe/a.md</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";

    #[test]
    fn parses_dsml_invoke_with_string_param() {
        let (_, calls) = parse_content_tool_calls(DSML_READ, &names()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "builtin:read_file");
        let args: serde_json::Value = serde_json::from_str(&calls[0].arguments_json).unwrap();
        assert_eq!(
            args.get("path").and_then(|v| v.as_str()),
            Some("probe/a.md")
        );
    }

    #[test]
    fn parses_dsml_with_leading_prose_and_keeps_remaining() {
        let text = format!("Step 5 — read probe/a.md back.\n{DSML_READ}");
        let (remaining, calls) = parse_content_tool_calls(&text, &names()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "builtin:read_file");
        assert!(remaining.contains("Step 5 — read probe/a.md back."));
        assert!(!remaining.contains("DSML"));
    }

    #[test]
    fn parses_dsml_structured_json_param() {
        let text = "<｜｜DSML｜｜ invoke name=\"builtin:ask_questions\">\n<｜｜DSML｜｜ parameter name=\"questions\" string=\"false\">[{\"question\": \"从哪出发？\", \"header\": \"出发\"}]</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>";
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:ask_questions");
        let args: serde_json::Value = serde_json::from_str(&calls[0].arguments_json).unwrap();
        assert!(args.get("questions").unwrap().is_array());
    }

    #[test]
    fn parses_dsml_invoke_without_params() {
        let text = "<｜｜DSML｜｜ invoke name=\"builtin__read_file\"></｜｜DSML｜｜ invoke>";
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls[0].name, "builtin:read_file");
        assert_eq!(calls[0].arguments_json, "{}");
    }

    #[test]
    fn parses_multiple_dsml_invokes() {
        let text = format!("{DSML_READ}\n{DSML_READ}");
        let (_, calls) = parse_content_tool_calls(&text, &names()).unwrap();
        assert_eq!(calls.len(), 2);
    }

    #[test]
    fn rejects_dsml_invoke_for_unregistered_tool_only_if_nothing_else() {
        // 未注册工具名也会产出调用（执行层负责 ok=false 回灌），不能静默吞掉。
        let text = "<｜｜DSML｜｜ invoke name=\"totally_unknown_tool\"></｜｜DSML｜｜ invoke>";
        let (_, calls) = parse_content_tool_calls(text, &names()).unwrap();
        assert_eq!(calls.len(), 1);
    }
}
