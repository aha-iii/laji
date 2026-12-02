//! `builtin:web_search`：实时网页搜索。
//! 引擎实现（多 provider 链式兜底）在 `laji_core::websearch`，本文件只做
//! 工具面（参数解析 / 输出格式化）。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{
    websearch, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind, WebToolsSection,
};
use serde::Deserialize;

use crate::web_util::http_client;
use crate::{err_output, ok_output, parse_args};

pub struct WebSearchTool {
    cfg: WebToolsSection,
}

impl WebSearchTool {
    pub fn new(cfg: WebToolsSection) -> Self {
        Self { cfg }
    }
}

#[derive(Deserialize)]
struct Args {
    query: String,
    #[serde(default)]
    max_results: Option<u32>,
}

#[async_trait]
impl Tool for WebSearchTool {
    fn name(&self) -> &str {
        "builtin:web_search"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Search the web for current information (news, weather, docs, APIs). Returns titles, URLs, and snippets. Use for live facts; pair with builtin:web_fetch to read a result page.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query" },
                    "max_results": { "type": "integer", "description": "Max results (default 5, max 10)" }
                },
                "required": ["query"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let query = args.query.trim();
        if query.is_empty() {
            return Ok(err_output("query must not be empty"));
        }
        let limit = args.max_results.unwrap_or(5).clamp(1, 10) as usize;
        let client = http_client(self.cfg.fetch_timeout_ms);

        let (hits, provider) = websearch::search_web(&client, &self.cfg, query, limit).await?;
        if hits.is_empty() {
            return Ok(err_output("no search results returned"));
        }
        Ok(ok_output(format_results(&hits, query, &provider)))
    }
}

fn format_results(hits: &[websearch::SearchHit], query: &str, provider: &str) -> String {
    let mut out = format!("# Web search: {query} (via {provider})\n\n");
    for (i, h) in hits.iter().enumerate() {
        out.push_str(&format!(
            "{}. **{}**\n   URL: {}\n   {}\n\n",
            i + 1,
            h.title.trim(),
            h.url.trim(),
            h.snippet.trim().lines().next().unwrap_or("")
        ));
    }
    out.trim().to_string()
}
