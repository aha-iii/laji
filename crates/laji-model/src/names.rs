//! 内部工具名 ↔ 厂商线上名映射。
//!
//! 内部名带命名空间（`builtin:read_file`、`mcp:github:search_issues`），但 OpenAI 与
//! Anthropic 都要求 function/tool name 匹配 `^[a-zA-Z0-9_-]{1,64}$`。本模块按一次请求的
//! 工具列表建立**双向表**：发送时内部名 → 线上名；收到 tool_call 时线上名 → 内部名。
//!
//! 不用固定的 `:` ↔ `__` 互换：MCP 工具名可能本身含 `__`，无表的反向替换不再是单射。
//! 历史消息里出现但已不在本次工具列表中的名字（例如 MCP server 下线后续聊），
//! 发送侧退化为确定性 sanitize，接收侧原样返回——Loop 会以「unknown tool」回灌模型。

use std::collections::HashMap;

use laji_core::{ModelConfig, ToolDefinition};

/// 厂商限制的最大长度。
const MAX_WIRE_LEN: usize = 64;

#[derive(Debug, Default, Clone)]
pub struct WireNames {
    to_wire: HashMap<String, String>,
    to_internal: HashMap<String, String>,
}

impl WireNames {
    pub fn from_tools(tools: &[ToolDefinition]) -> Self {
        let mut me = Self::default();
        for t in tools {
            if me.to_wire.contains_key(&t.name) {
                continue;
            }
            let mut wire = sanitize(&t.name);
            // 同一批工具 sanitize 后撞名时追加序号；截断时保证序号不被切掉。
            let mut n = 2;
            while me.to_internal.contains_key(&wire) {
                let suffix = format!("_{n}");
                let base: String = wire.chars().take(MAX_WIRE_LEN - suffix.len()).collect();
                wire = format!("{base}{suffix}");
                n += 1;
            }
            me.to_internal.insert(wire.clone(), t.name.clone());
            me.to_wire.insert(t.name.clone(), wire);
        }
        me
    }

    /// 内部名 → 线上名；表外名字用确定性 sanitize（用于历史消息中的旧 tool_call）。
    pub fn wire(&self, internal: &str) -> String {
        self.to_wire
            .get(internal)
            .cloned()
            .unwrap_or_else(|| sanitize(internal))
    }

    /// 线上名 → 内部名；表外尝试 `builtin:` / `builtin_` 前缀后再原样返回。
    pub fn internal(&self, wire: &str) -> String {
        if let Some(internal) = self.to_internal.get(wire) {
            return internal.clone();
        }
        if self.to_wire.contains_key(wire) {
            return wire.to_string();
        }
        // OpenAI wire sanitize：`:` → `__`；须在单下划线 `builtin_` 之前匹配。
        if let Some(rest) = wire.strip_prefix("builtin__") {
            let candidate = format!("builtin:{rest}");
            if self.has_internal(&candidate) {
                return candidate;
            }
        }
        if let Some(rest) = wire.strip_prefix("builtin_") {
            let candidate = format!("builtin:{rest}");
            if self.has_internal(&candidate) {
                return candidate;
            }
        }
        if !wire.contains(':') {
            let candidate = format!("builtin:{wire}");
            if self.has_internal(&candidate) {
                return candidate;
            }
        }
        wire.to_string()
    }

    /// 是否为本次请求工具列表中的内部名。
    pub fn has_internal(&self, internal: &str) -> bool {
        self.to_wire.contains_key(internal)
    }
}

/// 按模型配置一次请求建立 wire 名双向表。
pub fn wire_names_for_config(_config: &ModelConfig, tools: &[ToolDefinition]) -> WireNames {
    WireNames::from_tools(tools)
}

/// `:` → `__`，其它非法字符 → `_`，截断到 64。仅用作确定性回退与初始候选。
fn sanitize(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        match c {
            ':' => out.push_str("__"),
            c if c.is_ascii_alphanumeric() || c == '_' || c == '-' => out.push(c),
            _ => out.push('_'),
        }
    }
    if out.is_empty() {
        out.push_str("tool");
    }
    out.chars().take(MAX_WIRE_LEN).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolKind;

    fn def(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }
    }

    #[test]
    fn roundtrip_namespaced_names() {
        let names = WireNames::from_tools(&[def("builtin:read_file"), def("mcp:gh:search")]);
        assert_eq!(names.wire("builtin:read_file"), "builtin__read_file");
        assert_eq!(names.internal("builtin__read_file"), "builtin:read_file");
        assert_eq!(names.internal("mcp__gh__search"), "mcp:gh:search");
        assert!(names
            .wire("mcp:gh:search")
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    }

    #[test]
    fn collisions_get_distinct_wire_names() {
        // `a:b` 与 `a__b` sanitize 后相同，必须仍能双向区分。
        let names = WireNames::from_tools(&[def("a:b"), def("a__b")]);
        let w1 = names.wire("a:b");
        let w2 = names.wire("a__b");
        assert_ne!(w1, w2);
        assert_eq!(names.internal(&w1), "a:b");
        assert_eq!(names.internal(&w2), "a__b");
    }

    #[test]
    fn long_names_are_truncated_to_limit() {
        let long = format!("mcp:srv:{}", "x".repeat(100));
        let names = WireNames::from_tools(&[def(&long)]);
        let w = names.wire(&long);
        assert_eq!(w.len(), MAX_WIRE_LEN);
        assert_eq!(names.internal(&w), long);
    }

    #[test]
    fn unknown_names_fall_back_deterministically() {
        let names = WireNames::default();
        assert_eq!(names.wire("builtin:grep"), "builtin__grep");
        assert_eq!(names.internal("whatever"), "whatever");
    }
}
