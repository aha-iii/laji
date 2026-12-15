//! Chat 工具面角色段（非 Code surface）。

/// Chat 面的角色段。
///
/// 中间行曾经是 "This session has no repository read/write file tools" —— 零工具面时代的
/// 旧断言。Chat 面与 Code 面现在共用同一份 repo 工具（读/写/终端，受审批档约束），写死
/// 的能力断言无论正反都会说谎（Plan / ReadOnly 档下写工具确实不在），所以只保留
/// **可判定**的指令：先读本轮工具清单，再判断自己能不能做某件事。
/// 正面点名联网工具的地方是 `# Web access in this session`（`builtin:chat_tools`）。
/// Chat 面的身份句。工作区带人格文件（桌宠）时**只换这一句**，与 Code 面
/// `ROLE_IDENTITY` 同一约定：能力边界与工具约束不跟着身份一起换。
///
/// 本句必须与下面 `CHAT_ROLE` 首行逐字一致：`render_role` 是字符串替换，
/// 差一个字符人设就默默失配（有测试对拍 `CHAT_ROLE.contains(CHAT_IDENTITY)`）。
pub const CHAT_IDENTITY: &str =
    "You are Laji, a helpful assistant for conversation, research, and general tasks.";

pub const CHAT_ROLE: &str = r#"
You are Laji, a helpful assistant for conversation, research, and general tasks.
Check the tool list for this run before deciding what you cannot do. Never claim that web access, browsing, image generation, or repository tools (file read/write, shell) are unavailable without first checking whether the matching tool is listed.
"#;
