//! LLM function-calling 参数 schema 校验与模型网关 schema 错误解析。
//!
//! OpenAI / 多数兼容网关要求 `parameters` 为可编译的 JSON Schema 子集；MCP server 常暴露
//! 带 union type、`oneOf` 等网关不接受的结构。注册前展平/合并为 object 子集，避免跳过工具或整轮对话失败。

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::composer_tool_aliases::{internal_from_composer_wire, normalize_composer_wire_name};
use crate::ToolDefinition;

const UNSUPPORTED_KEYWORDS: &[&str] = &[
    "$ref",
    "$defs",
    "definitions",
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
];

/// `$ref` 展开最大深度；更深或循环引用降级为 `{ "type": "object" }`。
const MAX_SCHEMA_REF_DEPTH: usize = 8;

/// 厂商 wire 名：`:` → `__`，非法字符 → `_`，最长 64（与 `laji-model::names` 一致）。
pub fn wire_tool_name(internal: &str) -> String {
    let mut out = String::with_capacity(internal.len() + 4);
    for c in internal.chars() {
        match c {
            ':' => out.push_str("__"),
            c if c.is_ascii_alphanumeric() || c == '_' || c == '-' => out.push(c),
            _ => out.push('_'),
        }
    }
    if out.is_empty() {
        out.push_str("tool");
    }
    out.chars().take(64).collect()
}

/// 按 wire 名在工具列表中反查内部名。
pub fn internal_tool_name_from_wire(wire: &str, tools: &[ToolDefinition]) -> Option<String> {
    let wire = normalize_composer_wire_name(wire);
    if let Some(internal) = internal_from_composer_wire(wire, tools) {
        return Some(internal);
    }
    if let Some(found) = tools
        .iter()
        .find(|t| wire_tool_name(&t.name) == wire)
        .map(|t| t.name.clone())
    {
        return Some(found);
    }
    // 模型省略 builtin: 前缀（write_file / grep）。
    if !wire.contains(':') {
        let candidate = format!("builtin:{wire}");
        if tools.iter().any(|t| t.name == candidate) {
            return Some(candidate);
        }
    }
    None
}

/// `mcp:<server>:<tool>` → `<server>`。
pub fn mcp_server_from_tool_name(name: &str) -> Option<String> {
    if !name.starts_with("mcp:") {
        return None;
    }
    let rest = name.strip_prefix("mcp:")?;
    let server = rest.split(':').next()?;
    if server.is_empty() {
        return None;
    }
    Some(server.to_string())
}

/// 模型返回的 `model error: http 400: Failed to compile json schema for tool \`...\`` 等。
pub fn is_model_tool_schema_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("json schema") || lower.contains("jsonschema") || lower.contains("compile json")
}

/// 从模型错误文本中提取 wire 工具名（反引号、引号，或 Qwen 式 `for tool mcp__…,`）。
pub fn parse_invalid_tool_wire_name(message: &str) -> Option<String> {
    if let Some(i) = message.find('`') {
        let rest = &message[i + 1..];
        if let Some(j) = rest.find('`') {
            let name = rest[..j].trim();
            if looks_like_wire_tool_name(name) {
                return Some(name.to_string());
            }
        }
    }
    for marker in ["tool `", "tool '", "tool \""] {
        if let Some(i) = message.find(marker) {
            let rest = &message[i + marker.len()..];
            let end = rest.find(['`', '\'', '"']).unwrap_or(rest.len().min(80));
            let name = rest[..end].trim();
            if looks_like_wire_tool_name(name) {
                return Some(name.to_string());
            }
        }
    }
    // OpenAI / Qwen：`invalid JSON schema for tool mcp__server__name, tools[15]…`
    for marker in ["for tool ", "schema for tool ", "param\":\"tool "] {
        if let Some(i) = message.find(marker) {
            let token = take_wire_tool_token(&message[i + marker.len()..]);
            if looks_like_wire_tool_name(&token) {
                return Some(token);
            }
        }
    }
    if let Some(i) = message.find("mcp__") {
        let token = take_wire_tool_token(&message[i..]);
        if looks_like_wire_tool_name(&token) {
            return Some(token);
        }
    }
    if let Some(i) = message.find("builtin__") {
        let token = take_wire_tool_token(&message[i..]);
        if looks_like_wire_tool_name(&token) {
            return Some(token);
        }
    }
    None
}

fn take_wire_tool_token(s: &str) -> String {
    s.chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect()
}

fn looks_like_wire_tool_name(s: &str) -> bool {
    !s.is_empty() && (s.starts_with("mcp__") || s.starts_with("builtin__"))
}

/// 将 MCP `tools/list` 的 `inputSchema` 展平为 LLM 网关可接受的子集：
/// - 内联 `$ref` / `$defs` / `definitions`
/// - 循环或超深 `$ref` 降级为通用 object
/// - `type: ["string","null"]` 取首个非 null 分支
/// - `oneOf` / `anyOf` / `allOf` 合并为单一 object（properties 并集，required 并集）
pub fn flatten_tool_parameters_schema(schema: Value) -> Value {
    if !schema.is_object() {
        return Value::Object(Default::default());
    }
    let root = schema.clone();
    let mut scoped_defs = HashMap::new();
    if let Value::Object(map) = &schema {
        collect_schema_defs(map, &mut scoped_defs);
    }
    flatten_schema_node(&schema, &root, &scoped_defs, &mut HashSet::new(), 0)
}

/// 展平后再补齐缺省字段；MCP 注册与校验入口应优先走此函数。
pub fn prepare_tool_parameters_schema(schema: Value) -> Value {
    normalize_tool_parameters_schema(flatten_tool_parameters_schema(schema))
}

/// 展平 + 校验；成功时返回可发给模型的 schema。
pub fn prepare_and_validate_mcp_tool_parameters_schema(schema: &Value) -> Result<Value, String> {
    let prepared = prepare_tool_parameters_schema(schema.clone());
    validate_tool_parameters_schema(&prepared).map(|()| prepared)
}

fn collect_schema_defs(map: &serde_json::Map<String, Value>, out: &mut HashMap<String, Value>) {
    for key in ["$defs", "definitions"] {
        if let Some(Value::Object(defs)) = map.get(key) {
            for (name, def) in defs {
                out.entry(name.clone()).or_insert_with(|| def.clone());
            }
        }
    }
}

fn collapse_type_array(value: &Value) -> Option<Value> {
    let arr = value.as_array()?;
    let picked = arr
        .iter()
        .find(|t| t.as_str() != Some("null"))
        .or_else(|| arr.first())?;
    Some(picked.clone())
}

fn json_pointer_get(value: &Value, pointer: &str) -> Option<Value> {
    let mut current = value;
    for segment in pointer.split('/') {
        if segment.is_empty() {
            continue;
        }
        let key = segment.replace("~1", "/").replace("~0", "~");
        current = match current {
            Value::Object(map) => map.get(&key)?,
            _ => return None,
        };
    }
    Some(current.clone())
}

fn resolve_schema_ref(
    ref_path: &str,
    root: &Value,
    scoped_defs: &HashMap<String, Value>,
) -> Option<Value> {
    if ref_path == "#" {
        return Some(root.clone());
    }
    for prefix in ["#/$defs/", "#/definitions/"] {
        if let Some(name) = ref_path.strip_prefix(prefix) {
            return scoped_defs.get(name).cloned();
        }
    }
    if let Some(pointer) = ref_path.strip_prefix("#/") {
        return json_pointer_get(root, pointer);
    }
    None
}

fn merge_schema_siblings(base: Value, original: &serde_json::Map<String, Value>) -> Value {
    let Value::Object(mut base_map) = base else {
        return base;
    };
    for (key, value) in original {
        if matches!(
            key.as_str(),
            "$ref"
                | "$defs"
                | "definitions"
                | "oneOf"
                | "anyOf"
                | "allOf"
                | "not"
                | "if"
                | "then"
                | "else"
        ) {
            continue;
        }
        base_map.entry(key.clone()).or_insert_with(|| value.clone());
    }
    Value::Object(base_map)
}

fn schema_type_is_object(map: &serde_json::Map<String, Value>) -> bool {
    match map.get("type") {
        Some(Value::String(s)) => s == "object",
        Some(Value::Array(arr)) => arr.iter().any(|t| t.as_str() == Some("object")),
        None => map.contains_key("properties"),
        _ => false,
    }
}

/// 将 `oneOf` / `anyOf` / `allOf` 分支合并为 LLM 网关可接受的 object schema。
fn merge_composed_schema_branches(branches: &[Value]) -> Value {
    let object_maps: Vec<&serde_json::Map<String, Value>> = branches
        .iter()
        .filter_map(Value::as_object)
        .filter(|m| schema_type_is_object(m))
        .collect();

    if !object_maps.is_empty() {
        let mut properties = serde_json::Map::new();
        let mut required = HashSet::new();
        for branch in &object_maps {
            if let Some(props) = branch.get("properties").and_then(Value::as_object) {
                for (name, prop) in props {
                    properties
                        .entry(name.clone())
                        .or_insert_with(|| prop.clone());
                }
            }
            if let Some(req) = branch.get("required").and_then(Value::as_array) {
                for item in req {
                    if let Some(name) = item.as_str() {
                        required.insert(name.to_string());
                    }
                }
            }
        }
        let mut out = serde_json::Map::new();
        out.insert("type".into(), Value::String("object".into()));
        out.insert("properties".into(), Value::Object(properties));
        if !required.is_empty() {
            let mut names: Vec<_> = required.into_iter().collect();
            names.sort();
            out.insert(
                "required".into(),
                Value::Array(names.into_iter().map(Value::String).collect()),
            );
        }
        return Value::Object(out);
    }

    branches
        .first()
        .cloned()
        .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }))
}

fn flatten_composed_schema(
    map: &serde_json::Map<String, Value>,
    root: &Value,
    scoped_defs: &HashMap<String, Value>,
    resolving: &mut HashSet<String>,
    depth: usize,
) -> Option<Value> {
    let composed = map
        .get("oneOf")
        .or_else(|| map.get("anyOf"))
        .or_else(|| map.get("allOf"))?;
    let branches = composed.as_array()?;
    let flattened: Vec<Value> = branches
        .iter()
        .map(|branch| flatten_schema_node(branch, root, scoped_defs, resolving, depth))
        .collect();
    let merged = merge_composed_schema_branches(&flattened);
    let siblings: serde_json::Map<String, Value> = map
        .iter()
        .filter(|(key, _)| {
            !matches!(
                key.as_str(),
                "oneOf" | "anyOf" | "allOf" | "$defs" | "definitions" | "$ref"
            )
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    Some(merge_schema_siblings(merged, &siblings))
}

fn flatten_schema_node(
    node: &Value,
    root: &Value,
    scoped_defs: &HashMap<String, Value>,
    resolving: &mut HashSet<String>,
    depth: usize,
) -> Value {
    match node {
        Value::Object(map) => {
            if let Some(ref_path) = map.get("$ref").and_then(Value::as_str) {
                if depth >= MAX_SCHEMA_REF_DEPTH || !resolving.insert(ref_path.to_string()) {
                    resolving.remove(ref_path);
                    return serde_json::json!({ "type": "object" });
                }
                let resolved = resolve_schema_ref(ref_path, root, scoped_defs);
                let flattened = match resolved {
                    Some(target) => {
                        flatten_schema_node(&target, root, scoped_defs, resolving, depth + 1)
                    }
                    None => serde_json::json!({ "type": "object" }),
                };
                resolving.remove(ref_path);
                return merge_schema_siblings(flattened, map);
            }

            let mut child_defs = scoped_defs.clone();
            collect_schema_defs(map, &mut child_defs);

            if let Some(flattened) =
                flatten_composed_schema(map, root, &child_defs, resolving, depth)
            {
                return flattened;
            }

            if map.contains_key("not") {
                let siblings: serde_json::Map<String, Value> = map
                    .iter()
                    .filter(|(key, _)| key.as_str() != "not")
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
                if siblings.is_empty() {
                    return serde_json::json!({ "type": "object", "properties": {} });
                }
                return flatten_schema_node(
                    &Value::Object(siblings),
                    root,
                    &child_defs,
                    resolving,
                    depth,
                );
            }

            if map.contains_key("if") && map.contains_key("then") {
                let flattened = flatten_schema_node(
                    map.get("then").expect("checked then"),
                    root,
                    &child_defs,
                    resolving,
                    depth,
                );
                let siblings: serde_json::Map<String, Value> = map
                    .iter()
                    .filter(|(key, _)| !matches!(key.as_str(), "if" | "then" | "else"))
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
                return merge_schema_siblings(flattened, &siblings);
            }

            let mut out = serde_json::Map::new();
            for (key, value) in map {
                if matches!(
                    key.as_str(),
                    "$defs"
                        | "definitions"
                        | "$ref"
                        | "oneOf"
                        | "anyOf"
                        | "allOf"
                        | "not"
                        | "if"
                        | "then"
                        | "else"
                ) {
                    continue;
                }
                if key == "type" && value.is_array() {
                    if let Some(collapsed) = collapse_type_array(value) {
                        out.insert(key.clone(), collapsed);
                    }
                    continue;
                }
                out.insert(
                    key.clone(),
                    flatten_schema_node(value, root, &child_defs, resolving, depth),
                );
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| flatten_schema_node(item, root, scoped_defs, resolving, depth))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// 补齐 MCP / 网关常见缺省：`type: object` + `properties: {}`。
pub fn normalize_tool_parameters_schema(mut schema: Value) -> Value {
    if !schema.is_object() {
        return serde_json::json!({ "type": "object", "properties": {} });
    }
    let obj = schema.as_object_mut().expect("checked is_object");
    obj.entry("type")
        .or_insert_with(|| Value::String("object".into()));
    obj.entry("properties")
        .or_insert_with(|| Value::Object(Default::default()));
    schema
}

/// 顶层 `description` 兜底文本的长度上限（字符）。
const ROOT_DESCRIPTION_MAX_CHARS: usize = 200;

/// 出站前的 `parameters` schema：在 [`normalize_tool_parameters_schema`] 基础上补顶层 `description`。
///
/// Gemini（含经 OpenAI 兼容网关转发的 Gemini 模型）把 `description` 当成 schema 顶层必填项，
/// 缺了整轮直接 400：`schema at top-level requires unspecified property 'description'`，
/// 网关侧只会原样包成 `upstream_error`，看起来像模型不可用。OpenAI / Anthropic 均允许该字段，
/// 所以统一在出站前补上，不按厂商分叉。
///
/// 必须在 `laji-context` 的 slim 之后调用：slim 会剥掉非选择类工具 schema 里的所有 `description`。
pub fn tool_parameters_for_wire(tool: &ToolDefinition) -> Value {
    let mut schema = normalize_tool_parameters_schema(tool.parameters_schema.clone());
    let Some(obj) = schema.as_object_mut() else {
        return schema;
    };
    let has_description = obj
        .get("description")
        .and_then(Value::as_str)
        .is_some_and(|d| !d.trim().is_empty());
    if has_description {
        return schema;
    }
    let text = root_description_fallback(&tool.name, &tool.description);
    obj.insert("description".into(), Value::String(text));
    schema
}

/// 顶层 `description` 的兜底文本：用工具说明的第一行，空说明退回工具名。
///
/// 不复用整段 description：它可能上千字符（write_file / apply_patch 的工具说明就是），
/// 而这里只是为了让严格校验器过关。
fn root_description_fallback(name: &str, description: &str) -> String {
    let first_line = description
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if first_line.is_empty() {
        return format!("Arguments for tool `{name}`");
    }
    crate::text::truncate_chars(first_line, ROOT_DESCRIPTION_MAX_CHARS, "…")
}

/// 校验 schema 是否适合作为 LLM function `parameters` 发送；失败返回可读原因。
pub fn validate_tool_parameters_schema(schema: &Value) -> Result<(), String> {
    if let Some(reason) = forbidden_keyword_in_schema(schema) {
        return Err(reason);
    }
    let normalized = normalize_tool_parameters_schema(schema.clone());
    validate_schema_node(&normalized, "root")
}

fn forbidden_keyword_in_schema(v: &Value) -> Option<String> {
    match v {
        Value::Object(map) => {
            for key in UNSUPPORTED_KEYWORDS {
                if map.contains_key(*key) {
                    return Some(format!("unsupported keyword `{key}`"));
                }
            }
            if map.get("type").map_or(false, Value::is_array) {
                return Some("union type arrays are not supported".into());
            }
            for val in map.values() {
                if let Some(r) = forbidden_keyword_in_schema(val) {
                    return Some(r);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(r) = forbidden_keyword_in_schema(item) {
                    return Some(r);
                }
            }
        }
        _ => {}
    }
    None
}

fn validate_schema_node(schema: &Value, path: &str) -> Result<(), String> {
    let obj = schema
        .as_object()
        .ok_or_else(|| format!("{path}: schema must be an object"))?;
    for key in UNSUPPORTED_KEYWORDS {
        if obj.contains_key(*key) {
            return Err(format!("{path}: unsupported keyword `{key}`"));
        }
    }
    let ty = obj.get("type").and_then(Value::as_str).unwrap_or("object");
    if ty.contains('\0') || ty.is_empty() {
        return Err(format!("{path}: invalid type"));
    }
    if obj.get("type").map_or(false, Value::is_array) {
        return Err(format!("{path}: union type arrays are not supported"));
    }
    match ty {
        "object" => {
            if let Some(props) = obj.get("properties") {
                let props = props
                    .as_object()
                    .ok_or_else(|| format!("{path}.properties must be an object"))?;
                for (name, prop) in props {
                    validate_schema_node(prop, &format!("{path}.{name}"))?;
                }
            }
            if let Some(add) = obj.get("additionalProperties") {
                if !(add.is_boolean() || add.is_object()) {
                    return Err(format!(
                        "{path}.additionalProperties must be boolean or object"
                    ));
                }
                if let Some(inner) = add.as_object() {
                    validate_schema_node(
                        &Value::Object(inner.clone()),
                        &format!("{path}.additionalProperties"),
                    )?;
                }
            }
        }
        "array" => {
            if let Some(items) = obj.get("items") {
                validate_schema_node(items, &format!("{path}.items"))?;
            }
        }
        "string" | "number" | "integer" | "boolean" | "null" => {}
        other => return Err(format!("{path}: unsupported type `{other}`")),
    }
    Ok(())
}

/// 远端 MCP 工具：按 schema 兼容性拆分；不兼容的单独跳过，不牵连同 server 其它工具。
pub fn partition_mcp_tools_by_schema(
    remote: &[(String, Value)],
) -> (Vec<(String, Value)>, Vec<(String, String)>) {
    let mut ok = Vec::new();
    let mut skipped = Vec::new();
    for (name, schema) in remote {
        match prepare_and_validate_mcp_tool_parameters_schema(schema) {
            Ok(prepared) => ok.push((name.clone(), prepared)),
            Err(reason) => skipped.push((name.clone(), reason)),
        }
    }
    (ok, skipped)
}

/// 从已注册工具定义批量检查（测试 / 诊断）。
pub fn incompatible_tool_names(tools: &[ToolDefinition]) -> Vec<String> {
    tools
        .iter()
        .filter_map(|t| {
            validate_tool_parameters_schema(&t.parameters_schema)
                .err()
                .map(|e| format!("{}: {e}", t.name))
        })
        .collect()
}

/// 按 MCP server 名过滤要排除的集合（便于 Run 降级）。
pub fn mcp_servers_in_tools(tools: &[ToolDefinition]) -> HashSet<String> {
    tools
        .iter()
        .filter_map(|t| mcp_server_from_tool_name(&t.name))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ToolKind;

    fn def(name: &str, schema: Value) -> ToolDefinition {
        ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: schema,
            kind: ToolKind::ReadOnly,
        }
    }

    #[test]
    fn resolves_composer_grep_alias() {
        let tools = [def("builtin:grep", serde_json::json!({"type":"object"}))];
        assert_eq!(
            internal_tool_name_from_wire("grep", &tools),
            Some("builtin:grep".into())
        );
    }

    #[test]
    fn wire_name_matches_internal_colon_mapping() {
        assert_eq!(wire_tool_name("mcp:gh:search"), "mcp__gh__search");
        assert_eq!(
            internal_tool_name_from_wire(
                "mcp__recloud-mcp-entity-reads-salesone__search",
                &[def(
                    "mcp:recloud-mcp-entity-reads-salesone:search",
                    serde_json::json!({"type":"object"})
                )]
            ),
            Some("mcp:recloud-mcp-entity-reads-salesone:search".into())
        );
    }

    #[test]
    fn parses_qwen_invalid_json_schema_error_without_backticks() {
        let msg = r#"model error: http 400: {"error":{"message":"invalid JSON schema for tool mcp__recloud-mcp-entity-reads-salesone__search, tools[15].function.parameters: jsonschema compilation failed"}}"#;
        assert_eq!(
            parse_invalid_tool_wire_name(msg),
            Some("mcp__recloud-mcp-entity-reads-salesone__search".into())
        );
        assert!(is_model_tool_schema_error(msg));
    }

    #[test]
    fn rejects_defs_and_ref_anywhere_in_schema() {
        let with_defs = serde_json::json!({
            "type": "object",
            "$defs": { "X": { "type": "string" } },
            "properties": { "a": { "type": "string" } }
        });
        assert!(validate_tool_parameters_schema(&with_defs).is_err());
        let with_ref = serde_json::json!({
            "type": "object",
            "properties": { "filter": { "$ref": "#/$defs/X" } }
        });
        assert!(validate_tool_parameters_schema(&with_ref).is_err());
    }

    #[test]
    fn wire_parameters_fill_root_description_for_strict_gateways() {
        // Gemini 把 schema 顶层 `description` 当必填项，缺了整轮 400：
        // `schema at top-level requires unspecified property 'description'`。
        let mut tool = def(
            "builtin:read_file",
            serde_json::json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
        );
        tool.description =
            "Read a UTF-8 text file inside the workspace.\n\nPath is relative to the root."
                .into();
        let schema = tool_parameters_for_wire(&tool);
        assert_eq!(
            schema["description"],
            "Read a UTF-8 text file inside the workspace."
        );
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["properties"]["path"]["type"], "string");
    }

    #[test]
    fn wire_parameters_keep_explicit_root_description() {
        let mut tool = def(
            "builtin:grep",
            serde_json::json!({
                "type": "object",
                "description": "grep args",
                "properties": {}
            }),
        );
        tool.description = "Search file contents with a regex".into();
        assert_eq!(tool_parameters_for_wire(&tool)["description"], "grep args");
    }

    #[test]
    fn wire_parameters_root_description_falls_back_to_tool_name() {
        let mut tool = def("mcp:gh:search", serde_json::json!({ "type": "object" }));
        tool.description = "   \n ".into();
        assert_eq!(
            tool_parameters_for_wire(&tool)["description"],
            "Arguments for tool `mcp:gh:search`"
        );
    }

    #[test]
    fn wire_parameters_root_description_stays_within_budget() {
        // write_file / apply_patch 的工具说明上千字符，整段搬进 schema 只是白烧 token。
        let mut tool = def("builtin:write_file", serde_json::json!({ "type": "object" }));
        tool.description = "写".repeat(500);
        let out = tool_parameters_for_wire(&tool);
        let text = out["description"].as_str().expect("description");
        assert!(text.chars().count() <= ROOT_DESCRIPTION_MAX_CHARS);
        assert!(text.ends_with('…'));
    }

    #[test]
    fn prepare_flattens_defs_and_ref_for_gateway() {
        let raw = serde_json::json!({
            "type": "object",
            "$defs": { "Filter": { "type": "object", "properties": { "name": { "type": "string" } } } },
            "properties": { "filter": { "$ref": "#/$defs/Filter" } }
        });
        let prepared = prepare_tool_parameters_schema(raw);
        assert!(validate_tool_parameters_schema(&prepared).is_ok());
        assert!(forbidden_keyword_in_schema(&prepared).is_none());
        assert_eq!(prepared["properties"]["filter"]["type"], "object");
    }

    #[test]
    fn prepare_flattens_nested_defs_and_recursive_ref() {
        let raw = serde_json::json!({
            "type": "object",
            "properties": {
                "filter": {
                    "type": "object",
                    "properties": {
                        "logic": { "type": "string" },
                        "filters": {
                            "type": "array",
                            "items": { "$ref": "#" }
                        }
                    }
                },
                "linkEntities": {
                    "$defs": {
                        "RetrieveRecordsFilter": {
                            "type": "object",
                            "properties": {
                                "logic": { "type": "string" },
                                "filters": {
                                    "type": "array",
                                    "items": { "$ref": "#/$defs/RetrieveRecordsFilter" }
                                }
                            }
                        }
                    },
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "filter": { "$ref": "#/$defs/RetrieveRecordsFilter" }
                        }
                    }
                }
            }
        });
        let prepared = prepare_tool_parameters_schema(raw);
        assert!(
            prepare_and_validate_mcp_tool_parameters_schema(&prepared).is_ok(),
            "{prepared}"
        );
        assert!(forbidden_keyword_in_schema(&prepared).is_none());
    }

    #[test]
    fn prepare_collapses_union_type_arrays() {
        let raw = serde_json::json!({
            "type": "object",
            "properties": {
                "q": { "type": ["string", "null"] }
            }
        });
        let prepared = prepare_tool_parameters_schema(raw);
        assert!(validate_tool_parameters_schema(&prepared).is_ok());
        assert_eq!(prepared["properties"]["q"]["type"], "string");
    }

    #[test]
    fn parses_compile_schema_error_wire_name() {
        let msg = "model error: http 400: Failed to compile json schema for tool `mcp__recloud-mcp-entity-reads-salesone__search`";
        assert_eq!(
            parse_invalid_tool_wire_name(msg),
            Some("mcp__recloud-mcp-entity-reads-salesone__search".into())
        );
        assert!(is_model_tool_schema_error(msg));
    }

    #[test]
    fn rejects_union_type_arrays() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "q": { "type": ["string", "null"] }
            }
        });
        assert!(validate_tool_parameters_schema(&schema).is_err());
    }

    #[test]
    fn accepts_minimal_object_schema() {
        assert!(validate_tool_parameters_schema(&serde_json::json!({})).is_ok());
    }

    #[test]
    fn prepare_merges_one_of_object_branches() {
        let raw = serde_json::json!({
            "type": "object",
            "properties": {
                "metric": {
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "entity": { "type": "string" }
                            },
                            "required": ["name"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "expression": { "type": "string" }
                            }
                        }
                    ]
                }
            }
        });
        let prepared = prepare_and_validate_mcp_tool_parameters_schema(&raw)
            .expect("oneOf branches should merge");
        assert!(forbidden_keyword_in_schema(&prepared).is_none());
        let metric = &prepared["properties"]["metric"];
        assert_eq!(metric["type"], "object");
        assert!(metric["properties"]["name"].is_object());
        assert!(metric["properties"]["expression"].is_object());
    }

    #[test]
    fn prepare_merges_root_one_of_for_aggregate_style_tools() {
        let raw = serde_json::json!({
            "oneOf": [
                {
                    "type": "object",
                    "properties": {
                        "entity": { "type": "string" },
                        "aggregate": { "type": "string" }
                    },
                    "required": ["entity"]
                },
                {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" }
                    }
                }
            ]
        });
        let prepared = prepare_and_validate_mcp_tool_parameters_schema(&raw)
            .expect("root oneOf should flatten");
        assert_eq!(prepared["type"], "object");
        assert!(prepared["properties"]["entity"].is_object());
        assert!(prepared["properties"]["query"].is_object());
    }

    #[test]
    fn mcp_server_from_tool_name_parses_namespace() {
        assert_eq!(
            mcp_server_from_tool_name("mcp:recloud-mcp-entity-reads-salesone:search"),
            Some("recloud-mcp-entity-reads-salesone".into())
        );
        assert!(mcp_server_from_tool_name("builtin:grep").is_none());
    }
}
