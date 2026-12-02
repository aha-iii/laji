//! Chat 工具面角色段（非 Code surface）。

/// Chat 面（无仓库工具）的角色段。
///
/// 末行曾经是 "do not assume web search, browsing, or image tools exist unless they are
/// listed" —— 它描述的是 `chat_zero_tool` 还真的"什么都不给"的旧世界。现在 Chat 面
/// 实际提供了 `builtin:web_search` / `web_fetch` / `browser_*` / `generate_image`，
/// 于是这句落在全提示词最显眼位置的否定句变成了唯一的工具先验：模型据此回答
/// "我没有联网工具"(实测 194 会话中 3 次)，而工具其实就在手里。
///
/// 现在它只说**可判定的事**：先读本轮工具清单，再判断自己能不能做某件事。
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
This session has no repository read/write file tools — work with the tools actually provided in this run.
Check the tool list for this run before deciding what you cannot do. Never claim that web access, browsing, or image generation is unavailable without first checking whether the matching tool is listed.
"#;
