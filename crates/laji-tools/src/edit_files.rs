//! `builtin:edit_files`：一次调用提交多文件 PatchSet（replace / create / delete / rename），
//! 全部校验通过才落盘，任一写入失败回滚已写文件。

use std::path::Path;

use async_trait::async_trait;
use laji_core::{AgentError, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use laji_edit::PatchSet;
use serde_json::{Map, Value};

use crate::edit_common::{preview_patchset, run_patchset, MAX_CALL_CONTENT_BYTES};
use crate::parse_args;

/// 解析 `ops`：容忍模型漏写内层判别字段（或写成 `type` / `action` / `kind`），
/// 按对象形态能把意图唯一确定的就补齐；仍不确定的点名到 `ops[i]` 并给出合法取值。
///
/// 事故现场：模型按 `apply_patch` 的扁平形态写 `{"path":..,"hunks":[..]}`，回灌的
/// 却是 serde 原文 `missing field \`op\` at line 1 column 934`——看不出是第几个 op，也没有
/// 合法取值，模型只能整轮重发（同一个错误在一轮里连续出现两次）。
fn parse_patchset(json: &str) -> AgentResult<PatchSet> {
    let mut value: Value = parse_args(json)?;
    if let Some(ops) = value.get_mut("ops") {
        // 部分网关把 `ops` 当字符串参数下发（DSML `string="true"`）：先还原成结构。
        if let Some(s) = ops.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                *ops = parsed;
            }
        }
    }
    let Some(ops) = value.get_mut("ops").and_then(Value::as_array_mut) else {
        // 形态完全不对（缺 `ops`、不是数组）：交给 serde 报标准错误，不另造一套文案。
        return from_value(value);
    };
    let mut missing = Vec::new();
    for (i, op) in ops.iter_mut().enumerate() {
        let Some(obj) = op.as_object_mut() else {
            continue;
        };
        if obj.contains_key("op") {
            continue;
        }
        if let Some(alias) = ["type", "action", "kind", "operation"]
            .into_iter()
            .find_map(|k| obj.remove(k))
        {
            obj.insert("op".into(), alias);
            continue;
        }
        // 只看键集合就能定意图的三种形态；只有 `path` 时可能是 delete，但删除不可猜。
        let inferred = if obj.contains_key("hunks") {
            "replace"
        } else if obj.contains_key("content") {
            "create"
        } else if obj.contains_key("from") && obj.contains_key("to") {
            "rename"
        } else {
            missing.push(format!("ops[{i}] (keys: {})", keys_of(obj)));
            continue;
        };
        obj.insert("op".into(), Value::String(inferred.into()));
    }
    if !missing.is_empty() {
        return Err(AgentError::Tool(format!(
            "invalid arguments: {} has no `op`. Each entry needs exactly one of \"replace\" \
             (path + hunks), \"create\" (path + content), \"delete\" (path) or \"rename\" \
             (from + to). Example: {{\"op\":\"replace\",\"path\":\"a.rs\",\"hunks\":\
             [{{\"old\":\"x\",\"new\":\"y\"}}]}}",
            missing.join(", ")
        )));
    }
    from_value(value)
}

fn from_value(value: Value) -> AgentResult<PatchSet> {
    serde_json::from_value(value).map_err(|e| AgentError::Tool(format!("invalid arguments: {e}")))
}

fn keys_of(obj: &Map<String, Value>) -> String {
    obj.keys().cloned().collect::<Vec<_>>().join(", ")
}

pub struct EditFilesTool;

#[async_trait]
impl Tool for EditFilesTool {
    fn name(&self) -> &str {
        "builtin:edit_files"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Apply several file operations as one transaction: every op is validated first (paths inside the \
                 workspace, hunks found, targets exist / do not exist as required) and nothing is written if any op \
                 fails; if a write fails midway, files already written are rolled back. Each path may appear only \
                 once. One call may add at most {MAX_CALL_CONTENT_BYTES} bytes of new text (~{} tokens) across all ops. \
                 Every entry of `ops` must carry `op`: one of \"replace\" (path + hunks), \"create\" (path + content), \
                 \"delete\" (path) or \"rename\" (from + to) — e.g. {{\"op\":\"replace\",\"path\":\"a.rs\",\"hunks\":[{{\"old\":\"x\",\"new\":\"y\"}}]}}. \
                 Use this instead of several apply_patch/write_file calls when a change spans files. Returns per-file \
                 results and notes about hunks that only matched after whitespace/indentation normalization.",
                MAX_CALL_CONTENT_BYTES / 4
            ),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "ops": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": { "type": "string", "enum": ["replace", "create", "delete", "rename"] },
                                "path": { "type": "string", "description": "replace / create / delete target" },
                                "hunks": {
                                    "type": "array",
                                    "description": "replace only",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "old": { "type": "string" },
                                            "new": { "type": "string" },
                                            "replace_all": { "type": "boolean" }
                                        },
                                        "required": ["old", "new"]
                                    }
                                },
                                "content": { "type": "string", "description": "create only: full file content" },
                                "overwrite": { "type": "boolean", "description": "create only: allow replacing an existing file (default false)" },
                                "from": { "type": "string", "description": "rename only" },
                                "to": { "type": "string", "description": "rename only; must not exist" }
                            },
                            "required": ["op"]
                        }
                    }
                },
                "required": ["ops"]
            }),
            kind: ToolKind::Write,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let ps = parse_patchset(arguments_json)?;
        run_patchset(&ps, workspace, |applied| {
            let mut out = format!(
                "applied {} op(s), {} file(s) changed\n",
                ps.ops.len(),
                applied.files.len()
            );
            out.push_str(applied.summary().trim_end());
            out
        })
    }

    async fn preview(&self, arguments_json: &str, workspace: &Path) -> Option<String> {
        let ps = parse_patchset(arguments_json).ok()?;
        preview_patchset(&ps, workspace)
    }
}
