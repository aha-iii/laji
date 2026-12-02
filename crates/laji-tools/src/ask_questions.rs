//! `builtin:ask_questions`：多选澄清；Loop 拦截并走 `QuestionsProposed` 审批。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};

pub const ASK_QUESTIONS_TOOL: &str = "builtin:ask_questions";

pub struct AskQuestionsTool;

#[async_trait]
impl Tool for AskQuestionsTool {
    fn name(&self) -> &str {
        ASK_QUESTIONS_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Ask the user clarifying question(s) with fixed options before continuing. Use `steps` for multi-page wizards; legacy single `prompt` + `options` still supported. Set `multi_select: true` when the user may pick several options (answer comes back joined with 、).".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "prompt": { "type": "string", "description": "Single-step question text (legacy)" },
                    "options": {
                        "type": "array",
                        "description": "Options for legacy single-step prompt",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "label": { "type": "string" }
                            },
                            "required": ["id", "label"]
                        }
                    },
                    "steps": {
                        "type": "array",
                        "description": "Multi-step wizard pages; when non-empty, takes precedence over prompt/options",
                        "items": {
                            "type": "object",
                            "properties": {
                                "prompt": { "type": "string" },
                                "options": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "id": { "type": "string" },
                                            "label": { "type": "string" }
                                        },
                                        "required": ["id", "label"]
                                    }
                                },
                                "allow_custom": { "type": "boolean" },
                                "custom_option_id": { "type": "string" },
                                "multi_select": { "type": "boolean", "description": "Allow picking several options on this page (default false)" }
                            },
                            "required": ["prompt", "options"]
                        }
                    },
                    "allow_custom": { "type": "boolean", "description": "Allow free-text answer (default true)" },
                    "custom_option_id": { "type": "string", "description": "Id for the custom row (default other)" },
                    "multi_select": { "type": "boolean", "description": "Allow picking several options (default false)" }
                }
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        _arguments_json: &str,
        _workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        Ok(crate::ok_output(
            "ask_questions is handled by the runtime approval flow".into(),
        ))
    }
}
