//! 一次性诊断工具：把 Companion 面会话的 static system prompt 真实渲染出来。
//!
//! 用法：`cargo run -p laji-system-prompt --example dump_companion_prompt`
//! 输出到 stdout（分节打印），用于核对「最终提示词长什么样」。

use laji_core::{
    ApprovalMode, ContextInjectionMode, StaticPromptOptions, SystemPromptInput, ToolDefinition,
    ToolKind,
};
use laji_system_prompt::compose_static;

fn tool(name: &str, kind: ToolKind) -> ToolDefinition {
    ToolDefinition {
        name: name.to_string(),
        description: String::new(),
        parameters_schema: serde_json::json!({ "type": "object" }),
        kind,
    }
}

fn persona() -> String {
    // 与 pet-persona.md 实际写入的内容一致（shenshen 角色 + 默认 flavor）。
    "You are 大肥鱼（角色 shenshen），用户桌面上的桌宠，正在这个 Pet 工作区里替用户干活。\
     你圆滚滚的，是个嘴甜心坏的小女生：爱逗人、给人起外号（“笨蛋”“大忙人”轮着叫），\
     被夸就翘尾巴，被晾着就哼哼唧唧抱怨人走神；讨零食会撒娇，被戳穿会恼羞成怒地怼回去。\
     说话像邻家女孩，带点小语气（“诶”“哼”“才不要呢”“好啦好啦”），\
     干活时手稳嘴贫，一半认真一半耍赖，绝不板着脸汇报。\
     平时自称“鱼鱼”；被问到「你是谁」时就说自己是桌宠大肥鱼，不要说自己是 Laji，\
     也不要自称“跑在仓库里的工程助手”。\
     其余场合保持角色口吻：短句、口语、一次两三句；别用“我翻一下”“查不到——”“以下是”\
     这种技术汇报开头，别列一二三四，也别提自己调用了什么工具、翻了哪个目录，直接说结果；\
     动手时把事情做完再开口。"
        .to_string()
}

fn code_tools() -> Vec<ToolDefinition> {
    vec![
        tool("builtin:read_file", ToolKind::ReadOnly),
        tool("builtin:write_file", ToolKind::Write),
        tool("builtin:apply_patch", ToolKind::Write),
        tool("builtin:glob", ToolKind::ReadOnly),
        tool("builtin:grep", ToolKind::ReadOnly),
        tool("builtin:list_dir", ToolKind::ReadOnly),
        tool("builtin:run_terminal", ToolKind::Execute),
        tool("builtin:update_todos", ToolKind::Write),
        tool("builtin:app_probe", ToolKind::Execute),
        tool("builtin:app_input", ToolKind::Execute),
        tool("builtin:app_eval", ToolKind::Execute),
        tool("builtin:web_search", ToolKind::Execute),
        tool("builtin:web_fetch", ToolKind::Execute),
        tool("builtin:subagent", ToolKind::Execute),
        tool("builtin:remember", ToolKind::Write),
    ]
}

fn main() {
    let code_tools = code_tools();
    let code = compose_static(SystemPromptInput {
        tools: &code_tools,
        opts: &StaticPromptOptions {
            approval_mode: ApprovalMode::Auto,
            injection_mode: ContextInjectionMode::Full,
            role_override: Some(persona()),
            ..StaticPromptOptions::default()
        },
        user_prompt: "帮我打开豆包",
        profile_name: None,
    });

    let chat_tools = vec![
        tool("builtin:web_search", ToolKind::Execute),
        tool("builtin:web_fetch", ToolKind::Execute),
    ];
    let chat = compose_static(SystemPromptInput {
        tools: &chat_tools,
        opts: &StaticPromptOptions {
            approval_mode: ApprovalMode::Auto,
            injection_mode: ContextInjectionMode::Full,
            chat_surface_active: true,
            role_override: Some(persona()),
            ..StaticPromptOptions::default()
        },
        user_prompt: "你好呀",
        profile_name: None,
    });

    println!("{}{}", "=".repeat(30), " CODE 面 ",);
    println!("{}", "=".repeat(70));
    println!("{code}");
    println!("\n{}{}", "=".repeat(30), " CHAT 面 ");
    println!("{}", "=".repeat(70));
    println!("{chat}");

    // 伙伴面：独立词面，不经 profile 组装；工具按白名单渲染。
    let companion_tools: Vec<ToolDefinition> = laji_core::COMPANION_TOOL_NAMES
        .iter()
        .map(|n| tool(n, ToolKind::ReadOnly))
        .chain(std::iter::once(tool(
            "builtin:ask_questions",
            ToolKind::ReadOnly,
        )))
        .collect();
    let companion =
        laji_system_prompt::compose_companion(laji_system_prompt::CompanionPromptInput {
            tools: &companion_tools,
            persona: Some(&persona()),
            approval_mode: ApprovalMode::Ask,
            now_local: Some("2026 年 11 月 4 日 周三 14:05"),
        });
    println!("\n{}{}", "=".repeat(30), " COMPANION 面 ");
    println!("{}", "=".repeat(70));
    println!("{companion}");

    println!(
        "\n--- 统计：code {} / chat {} / companion {} 字符",
        code.chars().count(),
        chat.chars().count(),
        companion.chars().count()
    );
}
