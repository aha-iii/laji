//! `builtin:app_probe`：桌面渲染层探针。
//!
//! 采集 DOM 变更数/热点、长任务、主进程 IPC 调用数。这是渲染层「火焰图」的等价物：
//! 它把「界面卡 / 选不中」变成可比较的数字，用于证明或证伪「每帧重建 DOM」这类根因。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::host_bridge;
use crate::{err_output, ok_output, parse_args};

const DEFAULT_DURATION_MS: u64 = 1_500;
const MAX_DURATION_MS: u64 = 15_000;
/// 采样窗口之外还要留出 HTTP 往返与 renderer 启动的时间。
const TIMEOUT_MARGIN_MS: u64 = 10_000;

pub struct AppProbeTool;

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    target: Option<String>,
}

#[async_trait]
impl Tool for AppProbeTool {
    fn name(&self) -> &str {
        "builtin:app_probe"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Measure the running Laji desktop renderer: DOM mutation count and hotspots, long tasks, and main-process IPC call counts over a sampling window. This is how you turn \"the UI lags / selection breaks\" into numbers. Read-only; requires the desktop app to be running.".into(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "duration_ms": {
                        "type": "integer",
                        "description": "Sampling window in milliseconds (default 1500, max 15000)"
                    },
                    "root": {
                        "type": "string",
                        "description": "CSS selector for the observed subtree (default \".conversation\", falls back to body)"
                    },
                    "target": {
                        "type": "string",
                        "description": "Renderer target id; omit for the main window"
                    }
                }
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let duration_ms = args
            .duration_ms
            .unwrap_or(DEFAULT_DURATION_MS)
            .clamp(100, MAX_DURATION_MS);
        let body = json!({
            "duration_ms": duration_ms,
            "root": args.root,
            "target": args.target,
        });
        match host_bridge::post("/debug/probe", &body, duration_ms + TIMEOUT_MARGIN_MS).await {
            Ok(value) => Ok(ok_output(render(&value))),
            Err(msg) => Ok(err_output(msg)),
        }
    }
}

/// 把探针 JSON 渲染成紧凑的、模型可直接引用的文本。
fn render(v: &Value) -> String {
    let u = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
    let mut s = String::new();
    s.push_str(&format!(
        "# Renderer probe — {} ms on `{}`\n",
        u("durationMs"),
        v.get("root").and_then(Value::as_str).unwrap_or("?")
    ));
    s.push_str(&format!(
        "dom_mutations: {} (childList {}, characterData {})\n",
        u("domMutations"),
        u("childListMutations"),
        u("characterDataMutations")
    ));
    s.push_str(&format!(
        "long_tasks: {} ({} ms total)\n",
        u("longTasks"),
        u("longTaskMs")
    ));

    match v.get("ipcCalls").and_then(Value::as_object) {
        Some(ipc) if !ipc.is_empty() => {
            let mut pairs: Vec<(&str, u64)> = ipc
                .iter()
                .map(|(k, val)| (k.as_str(), val.as_u64().unwrap_or(0)))
                .collect();
            pairs.sort_by(|a, b| b.1.cmp(&a.1));
            let joined = pairs
                .iter()
                .map(|(k, n)| format!("{k}={n}"))
                .collect::<Vec<_>>()
                .join(", ");
            s.push_str(&format!(
                "ipc_calls ({} method(s)): {joined}\n",
                pairs.len()
            ));
        }
        Some(_) => s.push_str("ipc_calls: 0\n"),
        None => s.push_str("ipc_calls: not collected\n"),
    }

    if let Some(hot) = v.get("hotspots").and_then(Value::as_array) {
        if !hot.is_empty() {
            s.push_str("hotspots (most mutated first):\n");
            for (i, entry) in hot.iter().take(10).enumerate() {
                let name = entry.get(0).and_then(Value::as_str).unwrap_or("?");
                let n = entry.get(1).and_then(Value::as_u64).unwrap_or(0);
                s.push_str(&format!("  {}. {name}  {n}\n", i + 1));
            }
        }
    }

    if let Some(notes) = v.get("notes").and_then(Value::as_array) {
        for note in notes {
            if let Some(t) = note.as_str() {
                s.push_str(&format!("note: {t}\n"));
            }
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_the_decisive_metrics() {
        let v = json!({
            "durationMs": 1500,
            "root": "conversation nd-ui-laji",
            "domMutations": 19998,
            "childListMutations": 19980,
            "characterDataMutations": 18,
            "longTasks": 3,
            "longTaskMs": 1240,
            "hotspots": [["md-chunk", 12004], ["file-diff-code", 7990]],
            "ipcCalls": { "editor:list": 1650 }
        });
        let out = render(&v);
        assert!(out.contains("dom_mutations: 19998"));
        assert!(out.contains("editor:list=1650"));
        assert!(out.contains("1. md-chunk  12004"));
    }

    #[test]
    fn missing_ipc_counters_are_reported_not_faked() {
        let out = render(&json!({ "durationMs": 100, "root": "body", "hotspots": [] }));
        assert!(out.contains("ipc_calls: not collected"));
    }
}
