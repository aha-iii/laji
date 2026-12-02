//! `builtin:app_input`：向 Laji 桌面渲染进程合成真实键鼠输入。
//!
//! 走宿主桥 `/debug/input` → `webContents.sendInputEvent`。用真实输入而不是 JS 伪造
//! 选区，复现出来的证据才与用户操作等价（伪造选区会绕过导致选区失效的那条渲染路径）。
//! `ToolKind::Execute`（需要审批）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::host_bridge;
use crate::{err_output, ok_output, parse_args};

const INPUT_TIMEOUT_MS: u64 = 15_000;

const MODIFIERS: [&str; 4] = ["control", "shift", "alt", "meta"];
const KEY_TYPES: [&str; 3] = ["keyDown", "keyUp", "char"];

pub struct AppInputTool;

#[derive(Deserialize)]
struct Drag {
    to_x: f64,
    to_y: f64,
    #[serde(default)]
    steps: Option<u32>,
}

#[derive(Deserialize)]
struct Args {
    kind: String,
    /// `type` is a Rust keyword; the wire format keeps `type`.
    #[serde(default, rename = "type")]
    event_type: Option<String>,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    modifiers: Option<Vec<String>>,
    #[serde(default)]
    x: Option<f64>,
    #[serde(default)]
    y: Option<f64>,
    #[serde(default)]
    button: Option<String>,
    #[serde(default)]
    drag: Option<Drag>,
    #[serde(default)]
    target: Option<String>,
}

#[async_trait]
impl Tool for AppInputTool {
    fn name(&self) -> &str {
        "builtin:app_input"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Synthesize real keyboard or mouse input into the running Laji desktop renderer, so a bug can be reproduced exactly as the user hit it (real drag-select, real Ctrl+A). Requires approval. Use it together with builtin:app_probe to measure the effect.".into(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["key", "mouse"],
                        "description": "Input family"
                    },
                    "type": {
                        "type": "string",
                        "enum": ["keyDown", "keyUp", "char"],
                        "description": "Key event type; default keyDown"
                    },
                    "key": {
                        "type": "string",
                        "description": "Key code for kind=key, e.g. \"a\", \"Enter\", \"ArrowDown\""
                    },
                    "modifiers": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["control", "shift", "alt", "meta"] },
                        "description": "Held modifiers for kind=key"
                    },
                    "x": { "type": "number", "description": "CSS pixel X for kind=mouse" },
                    "y": { "type": "number", "description": "CSS pixel Y for kind=mouse" },
                    "button": {
                        "type": "string",
                        "enum": ["left", "middle", "right"],
                        "description": "Mouse button; default left"
                    },
                    "drag": {
                        "type": "object",
                        "description": "When present, performs mouseDown → N mouseMove steps → mouseUp. Use for drag-select.",
                        "properties": {
                            "to_x": { "type": "number", "description": "End X" },
                            "to_y": { "type": "number", "description": "End Y" },
                            "steps": { "type": "integer", "description": "Intermediate move count (default 12, max 200)" }
                        },
                        "required": ["to_x", "to_y"]
                    },
                    "target": {
                        "type": "string",
                        "description": "Renderer target id; omit for the main window"
                    }
                },
                "required": ["kind"]
            }),
            kind: ToolKind::Execute,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let event = match build_event(&args) {
            Ok(e) => e,
            Err(msg) => return Ok(err_output(msg)),
        };
        let body = json!({ "event": event, "target": args.target });
        match host_bridge::post("/debug/input", &body, INPUT_TIMEOUT_MS).await {
            Ok(_) => Ok(ok_output(describe(&args))),
            Err(msg) => Ok(err_output(msg)),
        }
    }
}

fn build_event(args: &Args) -> Result<Value, String> {
    let mut event = Map::new();
    match args.kind.trim() {
        "key" => {
            let key = args
                .key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .ok_or_else(|| "kind=key requires `key`".to_string())?;
            event.insert("kind".into(), json!("key"));
            event.insert("key".into(), json!(key));
            if let Some(t) = args.event_type.as_deref() {
                let t = t.trim();
                if !KEY_TYPES.contains(&t) {
                    return Err(format!(
                        "unsupported key type `{t}`; expected one of {KEY_TYPES:?}"
                    ));
                }
                event.insert("type".into(), json!(t));
            }
            if let Some(mods) = &args.modifiers {
                for m in mods {
                    let m = m.trim();
                    if !MODIFIERS.contains(&m) {
                        return Err(format!(
                            "unsupported modifier `{m}`; expected one of {MODIFIERS:?}"
                        ));
                    }
                }
                event.insert("modifiers".into(), json!(mods));
            }
        }
        "mouse" => {
            let x = args.x.ok_or_else(|| "kind=mouse requires x".to_string())?;
            let y = args.y.ok_or_else(|| "kind=mouse requires y".to_string())?;
            event.insert("kind".into(), json!("mouse"));
            event.insert("x".into(), json!(x));
            event.insert("y".into(), json!(y));
            if let Some(b) = args.button.as_deref() {
                let b = b.trim();
                if !["left", "middle", "right"].contains(&b) {
                    return Err(format!(
                        "unsupported button `{b}`; expected left/middle/right"
                    ));
                }
                event.insert("button".into(), json!(b));
            }
            if let Some(d) = &args.drag {
                let steps = d.steps.unwrap_or(12).clamp(1, 200);
                event.insert(
                    "drag".into(),
                    json!({ "to_x": d.to_x, "to_y": d.to_y, "steps": steps }),
                );
            }
        }
        other => {
            return Err(format!(
                "unsupported kind `{other}`; expected \"key\" or \"mouse\""
            ));
        }
    }
    Ok(Value::Object(event))
}

fn describe(args: &Args) -> String {
    match args.kind.trim() {
        "key" => {
            let mods = args
                .modifiers
                .as_deref()
                .map(|m| format!("{}+", m.join("+")))
                .unwrap_or_default();
            let t = args.event_type.as_deref().unwrap_or("keyDown");
            format!("sent {t} key {mods}{}", args.key.as_deref().unwrap_or("?"))
        }
        "mouse" => match &args.drag {
            Some(d) => format!(
                "dragged ({}, {}) -> ({}, {}) with {} steps",
                args.x.unwrap_or(0.0),
                args.y.unwrap_or(0.0),
                d.to_x,
                d.to_y,
                d.steps.unwrap_or(12).clamp(1, 200)
            ),
            None => format!(
                "clicked ({}, {})",
                args.x.unwrap_or(0.0),
                args.y.unwrap_or(0.0)
            ),
        },
        other => format!("sent {other} input"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(json: Value) -> Args {
        serde_json::from_value(json).expect("valid args")
    }

    #[test]
    fn builds_a_key_event_with_modifiers() {
        let a = args(json!({ "kind": "key", "key": "a", "modifiers": ["control"] }));
        let e = build_event(&a).unwrap();
        assert_eq!(e["kind"], "key");
        assert_eq!(e["key"], "a");
        assert_eq!(e["modifiers"][0], "control");
    }

    #[test]
    fn builds_a_drag_sequence() {
        let a = args(
            json!({ "kind": "mouse", "x": 10.0, "y": 20.0, "drag": { "to_x": 50.0, "to_y": 20.0 } }),
        );
        let e = build_event(&a).unwrap();
        assert_eq!(e["drag"]["to_x"], 50.0);
        assert_eq!(e["drag"]["steps"], 12);
    }

    #[test]
    fn rejects_unknown_kind_and_missing_fields() {
        assert!(build_event(&args(json!({ "kind": "touch" }))).is_err());
        assert!(build_event(&args(json!({ "kind": "key" }))).is_err());
        assert!(build_event(&args(json!({ "kind": "mouse", "x": 1.0 }))).is_err());
        assert!(build_event(&args(
            json!({ "kind": "key", "key": "a", "modifiers": ["hyper"] })
        ))
        .is_err());
    }
}
