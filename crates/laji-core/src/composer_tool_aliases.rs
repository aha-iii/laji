//! Cursor Composer client-tool loop 使用的短 wire 名（grep / read / shell）。
//!
//! 当 `ModelConfig` 指向 Composer 或本地 cursor-inference-proxy 时，OpenAI tools 数组
//! 应发送这些别名，以便模型在 CLIENT TOOL INVENTORY 里识别并调用。

use crate::ports::tool::ToolDefinition;

/// Composer / cursor-inference-proxy 是否应使用短 wire 名。
pub fn uses_composer_wire_names(model_id: &str, base_url: &str) -> bool {
    let id = model_id.trim().to_ascii_lowercase();
    if id.starts_with("composer") {
        return true;
    }
    let base = base_url.trim().to_ascii_lowercase();
    base.contains(":8787") || base.contains("cursor-inference")
}

/// Composer/Cursor 模型偶发使用的 wire 名变体 → 规范 wire 名（须在 [`composer_wire_alias`] 表内）。
pub fn normalize_composer_wire_name(wire: &str) -> &str {
    match wire.trim() {
        "update_todos_current" | "TodoWrite" | "todo_write" | "update_todo" => "update_todos",
        "spawn_subagent" | "task" => "subagent",
        _ => wire.trim(),
    }
}

/// 内部 builtin 名 → Composer 友好 wire 名；无别名则返回 `None`（走默认 sanitize）。
pub fn composer_wire_alias(internal: &str) -> Option<&'static str> {
    match internal {
        "builtin:read_file" => Some("read"),
        "builtin:list_dir" => Some("ls"),
        "builtin:glob" => Some("glob"),
        "builtin:grep" => Some("grep"),
        "builtin:write_file" => Some("write"),
        "builtin:apply_patch" => Some("edit"),
        "builtin:edit_files" => Some("edit_files"),
        "builtin:delete_file" => Some("delete"),
        "builtin:rename_file" => Some("rename"),
        "builtin:run_terminal" => Some("shell"),
        "builtin:lsp_symbol" => Some("lsp_symbol"),
        "builtin:update_todos" => Some("update_todos"),
        "builtin:subagent" => Some("subagent"),
        "builtin:spawn_subagent" => Some("subagent"),
        "builtin:async_subagent" => Some("async_subagent"),
        "builtin:wait_subagent" => Some("wait_subagent"),
        "builtin:list_subagents" => Some("list_subagents"),
        "builtin:cancel_subagent" => Some("cancel_subagent"),
        "builtin:suspend_subagent" => Some("suspend_subagent"),
        "builtin:resume_subagent" => Some("resume_subagent"),
        "builtin:send_subagent" => Some("send_subagent"),
        "builtin:remember" => Some("remember"),
        "builtin:switch_mode" => Some("switch_mode"),
        // 兼容旧会话回放：工具已移除，仅保留别名映射。
        "builtin:ask_questions" => Some("ask_questions"),
        _ => None,
    }
}

/// 按 Composer wire 名在工具列表中反查内部名。
pub fn internal_from_composer_wire(wire: &str, tools: &[ToolDefinition]) -> Option<String> {
    let wire = normalize_composer_wire_name(wire);
    tools.iter().find_map(|t| {
        composer_wire_alias(&t.name)
            .filter(|alias| *alias == wire)
            .map(|_| t.name.clone())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::tool::{ToolDefinition, ToolKind};

    fn def(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }
    }

    #[test]
    fn detects_composer_model_and_proxy_base_url() {
        assert!(uses_composer_wire_names("composer-2.5", ""));
        assert!(uses_composer_wire_names("auto", "http://127.0.0.1:8787/v1"));
        assert!(!uses_composer_wire_names(
            "gpt-4o",
            "https://api.openai.com/v1"
        ));
    }

    #[test]
    fn maps_grep_alias_roundtrip() {
        let tools = [def("builtin:grep"), def("builtin:glob")];
        assert_eq!(composer_wire_alias("builtin:grep"), Some("grep"));
        assert_eq!(
            internal_from_composer_wire("grep", &tools),
            Some("builtin:grep".into())
        );
    }

    #[test]
    fn normalizes_update_todos_hallucinations() {
        let tools = [def("builtin:update_todos")];
        assert_eq!(
            internal_from_composer_wire("update_todos_current", &tools),
            Some("builtin:update_todos".into())
        );
        assert_eq!(
            internal_from_composer_wire("TodoWrite", &tools),
            Some("builtin:update_todos".into())
        );
    }
}
