//! lazy 模式下缩短发往模型的 tool JSON schema。
//!
//! 选型关键 builtin（read/grep/glob/shell 等）保留短 description 与参数说明；
//! 其余 builtin 去掉 description 以省 token。

use crate::text::clip_chars;
use laji_core::ToolDefinition;

/// 发往模型前保留 top-level description 的最大字符数（选型 builtin）。
const MAX_SELECTION_DESC_CHARS: usize = 220;

/// 探索/执行边界上必须让模型看见的 builtin。
///
/// 联网工具在册是 2026-10-03 的补丁：它们**没有**任何提示词段替它们说话 ——
/// Chat 面不加载 `# Available tools`，Code 面的 off-repo 段只描述"什么时候该查"。
/// 描述一旦被置空，模型就只剩一个光秃秃的名字，于是出现"我这边没有联网工具"这种
/// 自述（实测 194 会话 3 次）。保留描述的成本是每轮百余字符。
const SELECTION_BUILTINS: &[&str] = &[
    "builtin:read_file",
    "builtin:read_tool_artifact",
    "builtin:read_cleared_result",
    "builtin:list_dir",
    "builtin:glob",
    "builtin:grep",
    "builtin:lsp_symbol",
    "builtin:run_terminal",
    "builtin:web_search",
    "builtin:web_fetch",
];

/// 写入/编辑类 builtin：调用边界只写在 description 里，schema 表达不了。
///
/// 清空描述后模型拿到的是「名字 + 一堆参数」，于是既不知道该优先 patch 改已有文件，
/// 也不知道单次 write 有体积上限、超长文件要拆成骨架 + 分段追加。实测后果是两种死法：
/// 一次性 write 撞满输出上限被截断后原样重发（2026-11-18），以及反复 read 同一个文件
/// 转到网关死循环检测把它掐掉（2026-11-19）。这两个工具的描述必须留着。
const ACTION_BUILTINS: &[&str] = &["builtin:write_file", "builtin:apply_patch"];

/// 写入/编辑类描述的体积上限：两条都是几百字符的完整句子，截断反而丢掉末尾的分片指引。
const MAX_ACTION_DESC_CHARS: usize = 600;

/// 为 model 请求生成 slim 副本；MCP 工具仅截短 top-level description。
pub fn slim_tool_definitions(tools: &[ToolDefinition]) -> Vec<ToolDefinition> {
    tools.iter().map(slim_one).collect()
}

fn slim_one(t: &ToolDefinition) -> ToolDefinition {
    ToolDefinition {
        name: t.name.clone(),
        description: slim_description(&t.name, &t.description),
        parameters_schema: slim_parameters_schema(&t.name, &t.parameters_schema),
        kind: t.kind,
    }
}

fn is_selection_builtin(name: &str) -> bool {
    SELECTION_BUILTINS.contains(&name)
}

fn is_action_builtin(name: &str) -> bool {
    ACTION_BUILTINS.contains(&name)
}

fn slim_description(name: &str, description: &str) -> String {
    if name.starts_with("mcp:") {
        return clip_chars(description, 120);
    }
    if !name.starts_with("builtin:") {
        return clip_chars(description, 120);
    }
    if is_action_builtin(name) {
        return clip_chars(description.trim(), MAX_ACTION_DESC_CHARS);
    }
    if !is_selection_builtin(name) || description.trim().is_empty() {
        return String::new();
    }
    compress_selection_description(description)
}

/// 超长时优先保留含禁止/边界语义的句段（如 run_terminal 的 Do NOT）。
fn compress_selection_description(description: &str) -> String {
    let trimmed = description.trim();
    if trimmed.len() <= MAX_SELECTION_DESC_CHARS {
        return trimmed.to_string();
    }
    for marker in [
        "Do NOT",
        "Never ",
        "NEVER ",
        "not for reading",
        "not for read",
    ] {
        if let Some(idx) = description.find(marker) {
            let tail = description[idx..].trim();
            if !tail.is_empty() {
                return clip_chars(tail, MAX_SELECTION_DESC_CHARS);
            }
        }
    }
    clip_chars(trimmed, MAX_SELECTION_DESC_CHARS)
}

// 裁剪实现已收敛到 `crate::text`（唯一实现，字符口径 + 边界安全）。
// 曾在此处的私有副本因「判定用字节、切取用字符」出现过预算静默失效，勿再就地重写。

fn slim_parameters_schema(name: &str, schema: &serde_json::Value) -> serde_json::Value {
    if name.starts_with("mcp:") || is_selection_builtin(name) || is_action_builtin(name) {
        return schema.clone();
    }
    strip_descriptions(schema.clone())
}

fn strip_descriptions(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(mut map) => {
            map.remove("description");
            map.remove("title");
            for (key, v) in map.iter_mut() {
                // `properties` / `$defs` 这一层是「名字 → schema」的映射，名字是参数名，
                // 不是 schema 注解：参数本身可能就叫 `description`，删了会留下悬空的 required，
                // 严格校验的上游（Gemini）整轮 400。
                *v = if is_name_to_schema_map(key) {
                    strip_schema_names(v.clone())
                } else {
                    strip_descriptions(v.clone())
                };
            }
            serde_json::Value::Object(map)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(strip_descriptions).collect())
        }
        other => other,
    }
}

/// 名字 → schema 的映射节点（`properties`、`patternProperties`、`$defs`、`definitions`）。
fn is_name_to_schema_map(key: &str) -> bool {
    matches!(key, "properties" | "patternProperties" | "$defs" | "definitions")
}

/// 保留映射里的名字，只清每个名字对应的 schema 节点内部。
fn strip_schema_names(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.into_iter()
                .map(|(name, schema)| (name, strip_descriptions(schema)))
                .collect(),
        ),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolKind;

    #[test]
    fn selection_builtin_keeps_description_and_param_hints() {
        let raw = ToolDefinition {
            name: "builtin:read_file".into(),
            description: "Read a UTF-8 text file inside the workspace.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "description": "args",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "relative path"
                    }
                },
                "required": ["path"]
            }),
            kind: ToolKind::ReadOnly,
        };
        let slim = slim_one(&raw);
        assert!(slim.description.contains("Read a UTF-8"));
        assert_eq!(
            slim.parameters_schema["properties"]["path"]["description"],
            "relative path"
        );
    }

    #[test]
    fn action_builtin_keeps_full_call_boundary_description() {
        // write_file / apply_patch 的「单次体积上限 + 大文件先写骨架再分段追加」只写在
        // description 里，schema 无法表达。被清空后模型会一次性吐完整文件撞满输出上限，
        // 或被截断后原样重发形成死循环 —— 断言末尾那句分片指引必须还在。
        let raw = ToolDefinition {
            name: "builtin:write_file".into(),
            description: "Create or fully overwrite a text file inside the workspace. Prefer \
                          builtin:apply_patch for edits to existing files. One call may add at most \
                          16384 bytes of new content; a larger call gets cut off mid-JSON at the \
                          model's output limit and nothing is written. For a long file, write a \
                          small skeleton first, then append one section per call with builtin:apply_patch."
                .into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "relative path" }
                },
                "required": ["path"]
            }),
            kind: ToolKind::Write,
        };
        let slim = slim_one(&raw);
        assert!(slim.description.contains("apply_patch"));
        assert!(
            slim.description.contains("skeleton first"),
            "分片指引被截掉了: {}",
            slim.description
        );
        assert_eq!(
            slim.parameters_schema["properties"]["path"]["description"],
            "relative path"
        );
    }

    #[test]
    fn non_selection_builtin_strips_descriptions() {
        let raw = ToolDefinition {
            name: "builtin:remember".into(),
            description: "Store a long-lived project memory.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "memory text"
                    }
                },
                "required": ["text"]
            }),
            kind: ToolKind::Write,
        };
        let slim = slim_one(&raw);
        assert!(slim.description.is_empty());
        assert!(slim.parameters_schema["properties"]["text"]
            .get("description")
            .is_none());
    }

    #[test]
    fn run_terminal_slim_keeps_description_clause() {
        // 文案镜像 `crates/laji-tools/src/run_terminal.rs::definition()`。压缩从**第一个**
        // marker（`Never `）起截断到 220 字符，所以：
        //   ✅ `Always pass \`description\`` 必须落在窗口内 —— 它是行尾描述（UI 的「｜ …」）
        //      唯一的存在依据，模型看不见就不会传，整条行尾槽永远为空；
        //   ❌ 末尾的读命令禁令本来就在窗口外（靠 FILE_IO 段与 host 重写兜底），不在此断言。
        // 这条测试的作用是：一旦有人把 description 指令挪到 `Never ` 之前或写得更长，立刻红。
        let raw = ToolDefinition {
            name: "builtin:run_terminal".into(),
            description: "Run a command in Windows PowerShell with cwd inside the workspace. Returns exit code, stdout and stderr. Commands are killed on timeout (default 120s). Never use interactive commands. Always pass `description`: one short sentence on what the command does (shown in the UI). Execution only — builds, tests, lint, git, package runners, env probes; piping output is fine (`npm run build 2>&1 | Select-Object -Last 40`). A statement whose LEADING command is `cat`/`type`/`Get-Content`/`head`/`tail`/`sed -n`/`grep`/`rg`/`findstr`/`find`/`Get-ChildItem`/`Select-String` is a read — use `builtin:read_file`, `builtin:grep`, or `builtin:glob` instead; the host rewrites or rejects those.".into(),
            parameters_schema: serde_json::json!({"type": "object"}),
            kind: ToolKind::Execute,
        };
        let slim = slim_one(&raw);
        assert!(
            slim.description
                .starts_with("Never use interactive commands."),
            "压缩窗口起点变了：{}",
            slim.description
        );
        assert!(
            slim.description.contains("Always pass `description`"),
            "行尾描述指令被 220 字符窗口截掉了：{}",
            slim.description
        );
        assert!(
            slim.description.chars().count() <= MAX_SELECTION_DESC_CHARS,
            "窗口按字符截断（truncate_chars），上限是 {} 字符，实际 {}",
            MAX_SELECTION_DESC_CHARS,
            slim.description.chars().count()
        );
    }

    /// 参数级 description 必须留给 shell —— 行尾槽的说明就是这个字段。
    #[test]
    fn run_terminal_keeps_param_descriptions() {
        let raw = ToolDefinition {
            name: "builtin:run_terminal".into(),
            description: "short".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": { "description": { "type": "string", "description": "One short sentence." } }
            }),
            kind: ToolKind::Execute,
        };
        let slim = slim_one(&raw);
        assert_eq!(
            slim.parameters_schema["properties"]["description"]["description"],
            "One short sentence."
        );
    }

    /// 联网工具的描述必须活到模型请求里 —— 模型自称"没有联网工具"的那次缺陷，
    /// 一半成因是这个描述被抹成了空字符串。
    #[test]
    fn web_tools_keep_their_description() {
        for (name, desc) in [
            (
                "builtin:web_search",
                "Search the web for current information (news, weather, docs, APIs).",
            ),
            (
                "builtin:web_fetch",
                "Fetch a public HTTP(S) URL and return readable text.",
            ),
        ] {
            let slim = slim_one(&ToolDefinition {
                name: name.into(),
                description: desc.into(),
                parameters_schema: serde_json::json!({"type": "object"}),
                kind: ToolKind::ReadOnly,
            });
            assert_eq!(slim.description, desc, "{name} lost its description");
        }
    }

    /// 参数名叫 `description` 的工具（generate_image / generate_video）不能被清空：
    /// 名字被当注解删掉后 `required: ["description"]` 悬空，Gemini 网关整轮 400
    /// （`schema at top-level requires unspecified property 'description'`）。
    #[test]
    fn property_named_description_survives_slim() {
        let raw = ToolDefinition {
            name: "builtin:generate_image".into(),
            description: "Generate an image from a text description.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "description": { "type": "string", "description": "Image prompt" },
                    "size": { "type": "string", "enum": ["1024x1024"] }
                },
                "required": ["description"]
            }),
            kind: ToolKind::Write,
        };
        let slim = slim_one(&raw);
        let props = &slim.parameters_schema["properties"];
        assert_eq!(props["description"]["type"], "string", "参数名被当成注解删了：{props}");
        assert_eq!(
            props["description"].get("description"),
            None,
            "参数自己的 description 注释仍应被清掉：{props}"
        );
        assert_eq!(slim.parameters_schema["required"][0], "description");
        assert_eq!(slim.parameters_schema.get("description"), None);
    }

    #[test]
    fn property_named_title_survives_slim() {
        let slim = slim_one(&ToolDefinition {
            name: "builtin:generate_video".into(),
            description: "Generate a video.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": { "title": { "type": "string" } },
                "required": ["title"]
            }),
            kind: ToolKind::Write,
        });
        assert_eq!(slim.parameters_schema["properties"]["title"]["type"], "string");
    }

    #[test]
    fn mcp_keeps_short_description() {
        let raw = ToolDefinition {
            name: "mcp:foo:search".into(),
            description: "Search entities".into(),
            parameters_schema: serde_json::json!({"type": "object"}),
            kind: ToolKind::ReadOnly,
        };
        let slim = slim_one(&raw);
        assert_eq!(slim.description, "Search entities");
    }
}
