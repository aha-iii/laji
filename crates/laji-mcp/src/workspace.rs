//! workspace 级 MCP 清单：`<workspace>/.laji/pet-mcp.json`。
//!
//! 引擎有两份**互不合并**的 MCP 清单：
//!
//! | 清单 | 谁看 | 文件 |
//! |------|------|------|
//! | 全局 | agent 面的 Run、`ListMcpServers`（空 `workspace_root`） | `config.toml` `[[mcp.servers]]` |
//! | workspace | 只挂到该 workspace 的宠物 Run | `<workspace>/.laji/pet-mcp.json` |
//!
//! 文件是 Cursor 的 mcp.json 格式（`{"mcpServers": {...}}`，也接受 `servers` 或直接一张表），
//! 桌宠工作台写的就是它；`disabled: true` 的条目跳过，与「引擎只连启用的」一致。
//! 解析只做格式搬运，合法性仍交给 [`laji_core::McpSection::partition_valid`]——单条写坏
//! 只跳过那一条，不能把宠物整只弄成没工具。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use laji_core::McpServerConfig;
use serde_json::Value;

/// 工作区清单文件名；与桌宠 `pet_toolkit.MCP_FILE` 同一个。
pub const WORKSPACE_MCP_FILE: &str = "pet-mcp.json";

/// `<workspace>/.laji/pet-mcp.json`。
pub fn workspace_mcp_path(workspace: &Path) -> PathBuf {
    workspace.join(".laji").join(WORKSPACE_MCP_FILE)
}

/// 读工作区清单；文件不存在 / 读不了 → 空表（工作区没有连接器，不是错误）。
pub fn load_workspace_mcp(workspace: &Path) -> Vec<McpServerConfig> {
    let path = workspace_mcp_path(workspace);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %path.display(), error = %e, "workspace mcp: 读取失败");
            }
            return Vec::new();
        }
    };
    match parse_workspace_mcp(&text) {
        Ok(servers) => servers,
        Err(e) => {
            tracing::warn!(path = %path.display(), error = %e, "workspace mcp: 不是合法 JSON，按空表处理");
            Vec::new()
        }
    }
}

/// 解析 Cursor 格式的清单正文。
pub fn parse_workspace_mcp(text: &str) -> Result<Vec<McpServerConfig>, serde_json::Error> {
    let payload: Value = serde_json::from_str(text)?;
    Ok(servers_from_value(&payload))
}

fn servers_from_value(payload: &Value) -> Vec<McpServerConfig> {
    let table = server_table(payload);
    let mut out = Vec::new();
    for (name, spec) in table {
        // 停用的条目引擎不连：工作台卡片显示「已停用」，手上就不该有它的工具。
        if spec.get("disabled").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if spec.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        out.push(to_config(name, spec));
    }
    out
}

/// `{mcpServers:{...}}` / `{servers:{...}}` / `{mcp:{...}}` / 直接一张表，按名字排序。
fn server_table(payload: &Value) -> Vec<(String, &Value)> {
    let Some(obj) = payload.as_object() else {
        return Vec::new();
    };
    for key in ["mcpServers", "servers", "mcp"] {
        if let Some(inner) = obj.get(key).and_then(Value::as_object) {
            return sorted(inner);
        }
    }
    let mut direct: Vec<(String, &Value)> = obj
        .iter()
        .filter(|(_, v)| v.is_object())
        .map(|(k, v)| (k.clone(), v))
        .collect();
    // 顶层还可能是 `{"version": "..."}` 这类标量设定，`filter` 已经把它们挡掉了。
    direct.sort_by(|a, b| a.0.cmp(&b.0));
    direct
}

fn sorted(map: &serde_json::Map<String, Value>) -> Vec<(String, &Value)> {
    let mut out: Vec<(String, &Value)> = map
        .iter()
        .filter(|(_, v)| v.is_object())
        .map(|(k, v)| (k.clone(), v))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn to_config(name: String, spec: &Value) -> McpServerConfig {
    let raw = str_field(spec, "type");
    let raw = if raw.is_empty() {
        str_field(spec, "transport")
    } else {
        raw
    };
    let transport = match raw.to_ascii_lowercase().as_str() {
        "http" | "streamable-http" | "streamable_http" | "sse" => "http".to_string(),
        "stdio" | "command" => "stdio".to_string(),
        _ if !str_field(spec, "url").is_empty() => "http".to_string(),
        _ => "stdio".to_string(),
    };
    McpServerConfig {
        name,
        transport,
        command: str_field(spec, "command"),
        args: spec
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        env: string_map(spec.get("env")),
        url: str_field(spec, "url"),
        headers: string_map(spec.get("headers")),
        auth: None,
        reconnect_max_attempts: 0,
        reconnect_backoff_ms: 0,
        kind: {
            let k = str_field(spec, "kind").to_ascii_lowercase();
            if k.is_empty() {
                "execute".to_string()
            } else {
                k
            }
        },
        trust_annotations: spec
            .get("trust_annotations")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        timeout_ms: spec.get("timeout_ms").and_then(Value::as_u64).unwrap_or(0),
        disabled_tools: spec
            .get("disabled_tools")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
    }
}

fn str_field(spec: &Value, key: &str) -> String {
    spec.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn string_map(value: Option<&Value>) -> BTreeMap<String, String> {
    value
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cursor_shape_and_skips_disabled() {
        let text = r#"{
            "mcpServers": {
                "pet-hands": {"command": "python.exe", "args": ["a.py"], "env": {"K": "v"}},
                "offline": {"command": "x.exe", "disabled": true},
                "remote": {"url": "https://example.test/mcp", "headers": {"A": "b"}}
            }
        }"#;
        let servers = parse_workspace_mcp(text).expect("json");
        let names: Vec<&str> = servers.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["pet-hands", "remote"]);
        assert_eq!(servers[0].transport, "stdio");
        assert_eq!(servers[0].args, vec!["a.py".to_string()]);
        assert_eq!(servers[0].env.get("K").map(String::as_str), Some("v"));
        assert_eq!(servers[1].transport, "http");
        assert_eq!(servers[1].headers.get("A").map(String::as_str), Some("b"));
    }

    #[test]
    fn accepts_bare_table_and_servers_key() {
        let bare = r#"{"one": {"command": "c"}}"#;
        assert_eq!(parse_workspace_mcp(bare).expect("json")[0].name, "one");
        let wrapped = r#"{"servers": {"two": {"type": "http", "url": "https://x.test/mcp"}}}"#;
        let servers = parse_workspace_mcp(wrapped).expect("json");
        assert_eq!(servers[0].name, "two");
        assert_eq!(servers[0].transport, "http");
    }

    #[test]
    fn bad_json_is_an_error_not_a_panic() {
        assert!(parse_workspace_mcp("{oops").is_err());
    }
}
