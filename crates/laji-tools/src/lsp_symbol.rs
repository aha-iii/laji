//! `builtin:lsp_symbol`：经 IDE 桥查询 LSP definition / references。
//!
//! **索引回退已随代码索引一同下线**（见 `docs/代码检索去索引化-设计与迁移.md`）：
//! 之前 IDE 桥不可用时会退到 `laji-index` 的符号表，那条路径把同步 SQLite 查询
//! 留在 Run 关键路径上（曾导致会话卡死），且需要 workspace 先建索引。
//! 现在桥不可用时直接提示改用 `builtin:grep` —— 与 Claude Code / Codex 的
//! 「无索引，模型自己写 regex」取向一致。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{current_run, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use reqwest::Client;
use serde::Deserialize;

use crate::{err_output, ok_output, parse_args};

const MAX_LOCATIONS: usize = 24;

pub struct LspSymbolTool {
    http: Client,
}

impl LspSymbolTool {
    pub fn new() -> Self {
        Self {
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(8))
                .build()
                .unwrap_or_else(|_| Client::new()),
        }
    }
}

impl Default for LspSymbolTool {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Deserialize)]
struct LspArgs {
    /// 相对 workspace 的路径。
    path: String,
    /// 1-based 行号。
    line: u32,
    /// 1-based 列号。
    column: u32,
    /// `definition` 或 `references`。
    query: String,
    /// 已废弃：旧版索引回退用的符号名；保留字段以免破坏既有调用方传参。
    #[serde(default)]
    #[allow(dead_code)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct BridgeResponse {
    #[serde(default)]
    locations: Vec<BridgeLocation>,
}

#[derive(Deserialize)]
struct BridgeLocation {
    path: String,
    line: u32,
    column: u32,
    #[serde(default)]
    preview: String,
}

#[async_trait]
impl Tool for LspSymbolTool {
    fn name(&self) -> &str {
        "builtin:lsp_symbol"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Query the IDE language server for symbol definition or references at a position (requires the IDE bridge / VS Code extension). Without a connected IDE bridge this tool cannot answer — use `builtin:grep` with a definition pattern instead.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "line": { "type": "integer", "description": "1-based line" },
                    "column": { "type": "integer", "description": "1-based column" },
                    "query": { "type": "string", "enum": ["definition", "references"], "description": "LSP query kind" }
                },
                "required": ["path", "line", "column", "query"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let _ = workspace;
        let args: LspArgs = parse_args(arguments_json)?;
        let q = args.query.trim().to_lowercase();
        if q != "definition" && q != "references" {
            return Ok(err_output("query must be `definition` or `references`"));
        }
        if args.line == 0 || args.column == 0 {
            return Ok(err_output("line and column must be >= 1"));
        }

        if let Some(run) = current_run() {
            if let Some(base) = run.ide_bridge_url.as_deref() {
                match self.query_bridge(base, &args).await {
                    Ok((text, _locations)) if !text.is_empty() => {
                        return Ok(ok_output(text));
                    }
                    Ok(_) => {}
                    Err(e) => {
                        return Ok(err_output(format!("IDE bridge query failed: {e}")));
                    }
                }
            }
        }

        Ok(err_output(
            "IDE bridge unavailable (no VS Code extension attached). \
             Use `builtin:grep` to locate the definition, e.g. \
             pattern `(fn|struct|enum|trait|impl|class|def|function|type|const)\\s+<name>\\b`.",
        ))
    }
}

impl LspSymbolTool {
    async fn query_bridge(
        &self,
        base: &str,
        args: &LspArgs,
    ) -> AgentResult<(String, Vec<BridgeLocation>)> {
        let url = format!("{}/lsp", base.trim_end_matches('/'));
        let resp = self
            .http
            .get(&url)
            .query(&[
                ("path", args.path.as_str()),
                ("line", &args.line.to_string()),
                ("column", &args.column.to_string()),
                ("query", args.query.trim()),
            ])
            .send()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("IDE bridge HTTP: {e}")))?;
        if !resp.status().is_success() {
            return Err(laji_core::AgentError::Tool(format!(
                "IDE bridge HTTP {}",
                resp.status()
            )));
        }
        let body: BridgeResponse = resp
            .json()
            .await
            .map_err(|e| laji_core::AgentError::Tool(format!("IDE bridge JSON: {e}")))?;
        if body.locations.is_empty() {
            return Ok((String::new(), Vec::new()));
        }
        let mut out = String::new();
        for loc in body.locations.iter().take(MAX_LOCATIONS) {
            out.push_str(&format!(
                "{}:{}:{}{}\n",
                loc.path,
                loc.line,
                loc.column,
                if loc.preview.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", loc.preview.trim())
                }
            ));
        }
        Ok((out, body.locations))
    }
}
