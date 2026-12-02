//! 拉闸第二道：`builtin:read_cleared_result` —— 取回被**清闸**淘汰的 tool 结果原文。
//!
//! ## 为什么「清」必须配一道「拉」
//!
//! 清闸的语义是 `clear_tool_uses`：丢掉 `tool_result` 的**内容**，保留那条 `tool_use`
//! 调用记录。模型因此仍然看得到「我用 `call_id=c1` 调过 grep，参数是 XXX」——
//! 这正是它取回原文所需的全部线索。
//!
//! 但「原文躺在数据库里」不等于「可恢复」。`pruned_tool_blobs` 表原本只为 UI 恢复服务
//! （人点一下展开），模型侧没有任何入口。缺这一道闸，清闸就从「淘汰」退化成「丢失」：
//! 模型要么凭残存的 head/tail 猜，要么重跑一遍工具（还可能因为副作用不能重跑）。
//!
//! ## 两个刻意的契约选择
//!
//! - **只要 `call_id`**：hash 由 store 侧按 `(run_id, call_id)` 反查。让模型先算
//!   SHA-256 再把 hash 传回来，等于把存储层实现细节漏进工具契约——契约只该暴露
//!   「你要收回哪一次调用的输出」这一个意图。
//! - **窄接口**（[`ClearedResultSource`]）：不复用 30 个方法的 `SessionStore`。
//!   拉闸只需要一个动作，收窄之后测试不必 mock 整个存储、换后端也只要求提供这一条。

use std::sync::Arc;

use laji_core::{
    AgentError, AgentResult, PullContext, PullGate, SessionStore, Tool, ToolDefinition,
    ToolInvocationResult, ToolKind,
};
use serde_json::json;

pub const READ_CLEARED_RESULT_TOOL: &str = "builtin:read_cleared_result";
pub const CLEARED_RESULT_PULL_GATE_ID: &str = "pull:cleared-result";

/// 取回「被清原文」所需的**最小**存储能力（依赖倒置）。
pub trait ClearedResultSource: Send + Sync {
    /// 按 `(run_id, call_id)` 取最近一次被清/剪前的原文；`None` = 没有可恢复的记录。
    fn get_cleared_result(&self, run_id: &str, call_id: &str) -> AgentResult<Option<String>>;
}

/// 把会话存储适配成窄接口。
pub struct SessionStoreSource(Arc<dyn SessionStore>);

impl SessionStoreSource {
    pub fn new(store: Arc<dyn SessionStore>) -> Self {
        Self(store)
    }
}

impl ClearedResultSource for SessionStoreSource {
    fn get_cleared_result(&self, run_id: &str, call_id: &str) -> AgentResult<Option<String>> {
        self.0.get_pruned_tool_blob_by_call(run_id, call_id)
    }
}

/// 把「清闸淘汰的原文」暴露成只读工具。
pub struct ClearedResultPullGate {
    source: Arc<dyn ClearedResultSource>,
}

impl ClearedResultPullGate {
    pub fn new(source: Arc<dyn ClearedResultSource>) -> Self {
        Self { source }
    }
}

fn tool_definition() -> ToolDefinition {
    ToolDefinition {
        name: READ_CLEARED_RESULT_TOOL.to_string(),
        description: "Read back the original, full text of an earlier tool result whose content \
                      was cleared to save context. Older results may appear as a short head/tail \
                      excerpt carrying a `chars omitted` or `(cleared)` marker — but the call \
                      record is kept, so you still know the `call_id` you used. Pass that \
                      `call_id` here to get the complete output back, instead of re-running the \
                      tool (which may be expensive or have side effects)."
            .to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "call_id": {
                    "type": "string",
                    "description": "The `call_id` of the tool call whose output you need back."
                }
            },
            "required": ["call_id"]
        }),
        kind: ToolKind::ReadOnly,
    }
}

/// 从参数里取 `call_id`；缺失/非法时给出可读错误。
fn parse_call_id(arguments_json: &str) -> AgentResult<String> {
    serde_json::from_str::<serde_json::Value>(arguments_json)
        .ok()
        .and_then(|v| {
            v.get("call_id")
                .and_then(|s| s.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .ok_or_else(|| {
            AgentError::Tool("read_cleared_result requires a non-empty `call_id`".to_string())
        })
}

impl PullGate for ClearedResultPullGate {
    fn id(&self) -> &str {
        CLEARED_RESULT_PULL_GATE_ID
    }

    /// 保留非零优先级：将来接入别的拉闸时，取回单条历史输出应排在后面。
    fn priority(&self) -> i32 {
        10
    }

    fn tool_definitions(&self) -> Vec<ToolDefinition> {
        vec![tool_definition()]
    }

    fn invoke(
        &self,
        ctx: &PullContext<'_>,
        tool_name: &str,
        arguments_json: &str,
    ) -> AgentResult<Option<String>> {
        if tool_name != READ_CLEARED_RESULT_TOOL {
            return Ok(None);
        }
        let call_id = parse_call_id(arguments_json)?;
        let found = self.source.get_cleared_result(ctx.run_id, &call_id)?;
        Ok(Some(match found {
            Some(text) => text,
            // 「没找到」是**正常结果**而不是错误：可能从未被清、清理发生在父 Run、
            // 或存储实现不支持反查。报错会让模型以为工具坏了而放弃；说明才有用。
            None => format!(
                "(no cleared result stored for call_id `{call_id}` in run `{}`. \
                 It may never have been cleared, or this store does not keep recoverable text.)",
                ctx.run_id
            ),
        }))
    }
}

/// `builtin:read_cleared_result` 的**工具包装**。
///
/// 包成 [`laji_core::Tool`] 就能复用审批、事件、UI 展示与结果剪枝链路；
/// Run 身份从 [`laji_core::current_run`] 的 task-local 取。
pub struct ReadClearedResultTool {
    source: Arc<dyn ClearedResultSource>,
}

impl ReadClearedResultTool {
    pub fn new(source: Arc<dyn ClearedResultSource>) -> Self {
        Self { source }
    }
}

#[async_trait::async_trait]
impl Tool for ReadClearedResultTool {
    fn name(&self) -> &str {
        READ_CLEARED_RESULT_TOOL
    }

    fn definition(&self) -> ToolDefinition {
        tool_definition()
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &std::path::Path,
    ) -> AgentResult<ToolInvocationResult> {
        let run = laji_core::current_run().ok_or_else(|| {
            AgentError::Tool(
                "read_cleared_result requires an active run context (none is set)".to_string(),
            )
        })?;
        let gate = ClearedResultPullGate::new(self.source.clone());
        let ctx = PullContext {
            run_id: &run.run_id,
            workspace,
        };
        let output = gate
            .invoke(&ctx, READ_CLEARED_RESULT_TOOL, arguments_json)?
            .unwrap_or_default();
        Ok(ToolInvocationResult {
            ok: true,
            output_bytes: output.len() as u32,
            output,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubSource(Option<String>);

    impl ClearedResultSource for StubSource {
        fn get_cleared_result(&self, _run_id: &str, _call_id: &str) -> AgentResult<Option<String>> {
            Ok(self.0.clone())
        }
    }

    fn gate(text: Option<&str>) -> ClearedResultPullGate {
        ClearedResultPullGate::new(Arc::new(StubSource(text.map(str::to_string))))
    }

    fn call(g: &ClearedResultPullGate, tool: &str, args: &str) -> AgentResult<Option<String>> {
        let ws = std::path::PathBuf::from("/ws");
        let ctx = PullContext {
            run_id: "r1",
            workspace: &ws,
        };
        g.invoke(&ctx, tool, args)
    }

    #[test]
    fn ignores_other_tools() {
        let g = gate(None);
        assert!(call(&g, "builtin:read_file", r#"{"call_id":"c1"}"#)
            .unwrap()
            .is_none());
    }

    #[test]
    fn returns_the_stored_original_text() {
        let g = gate(Some("FULL TEXT"));
        let out = call(&g, READ_CLEARED_RESULT_TOOL, r#"{"call_id":"c1"}"#)
            .unwrap()
            .unwrap();
        assert_eq!(out, "FULL TEXT");
    }

    #[test]
    fn missing_entry_is_explained_not_errored() {
        let g = gate(None);
        let out = call(&g, READ_CLEARED_RESULT_TOOL, r#"{"call_id":"c9"}"#)
            .unwrap()
            .unwrap();
        assert!(
            out.contains("no cleared result stored"),
            "不能报错，要说明原因"
        );
        assert!(out.contains("c9"), "要回显 call_id，便于模型核对");
    }

    #[test]
    fn empty_call_id_is_an_error() {
        let g = gate(None);
        let err = call(&g, READ_CLEARED_RESULT_TOOL, "{}").unwrap_err();
        assert!(err.to_string().contains("call_id"));
    }

    #[test]
    fn gate_is_addressable_and_exposes_its_tool() {
        let g = gate(None);
        assert_eq!(g.id(), CLEARED_RESULT_PULL_GATE_ID);
        assert_eq!(g.tool_definitions()[0].name, READ_CLEARED_RESULT_TOOL);
    }
}
