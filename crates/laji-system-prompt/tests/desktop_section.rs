//! `# Driving other apps` 段与 `builtin:computer_use` 的一致性护栏。
//!
//! 工具早就在注册表里了（`crates/laji-tools`，macOS only，`ToolKind::Execute`），
//! 但提示词里一度一个字都没有：模型只能从 schema 描述猜用法，遇到"帮我把这个按钮点一下"
//! 更愿意解释自己做不到。这份测试钉住的是「工具在 ⇒ 有使用时机，工具不在 ⇒ 一个字都不多」。

use laji_core::{
    ContextInjectionMode, StaticPromptOptions, SystemPromptInput, ToolDefinition, ToolKind,
};
use laji_system_prompt::PromptProfileCatalog;

const SECTION: &str = "# Driving other apps";
const TOOL: &str = "builtin:computer_use";

fn tool(name: &str, kind: ToolKind) -> ToolDefinition {
    ToolDefinition {
        name: name.into(),
        description: String::new(),
        parameters_schema: serde_json::json!({}),
        kind,
    }
}

fn tools(with_computer_use: bool) -> Vec<ToolDefinition> {
    let mut t = vec![
        tool("builtin:read_file", ToolKind::ReadOnly),
        tool("builtin:grep", ToolKind::ReadOnly),
        tool("builtin:apply_patch", ToolKind::Write),
    ];
    if with_computer_use {
        t.push(tool(TOOL, ToolKind::Execute));
    }
    t
}

fn prompt(defs: &[ToolDefinition]) -> String {
    let opts = StaticPromptOptions::default();
    let catalog = PromptProfileCatalog::builtin().unwrap();
    let profile = catalog.resolve_profile_name(&opts).to_string();
    laji_system_prompt::compose_static_with_catalog(
        &catalog,
        SystemPromptInput {
            tools: defs,
            opts: &opts,
            user_prompt: "task",
            profile_name: Some(&profile),
        },
    )
}

/// 工具在 ⇒ 段在，而且点名了工具本身（模型要能对上名字才知道该调谁）。
#[test]
fn section_appears_with_the_tool_and_names_it() {
    let text = prompt(&tools(true));
    assert!(text.contains(SECTION), "有 builtin:computer_use 却没有使用时机段");
    assert!(text.contains(TOOL), "段里必须出现工具名");
    // 人接管这条是这套东西的关键，掉了就等于没有保护。
    assert!(text.contains("user_took_over"), "段里必须交代 user_took_over 怎么办");
}

/// 工具不在（非 macOS、Chat 面、终稿阶段）⇒ 一个字都不多，别污染别的提示词。
#[test]
fn section_is_absent_without_the_tool() {
    for injection in [ContextInjectionMode::Lazy, ContextInjectionMode::Full] {
        let opts = StaticPromptOptions {
            injection_mode: injection,
            ..StaticPromptOptions::default()
        };
        let catalog = PromptProfileCatalog::builtin().unwrap();
        let profile = catalog.resolve_profile_name(&opts).to_string();
        let text = laji_system_prompt::compose_static_with_catalog(
            &catalog,
            SystemPromptInput {
                tools: &tools(false),
                opts: &opts,
                user_prompt: "task",
                profile_name: Some(&profile),
            },
        );
        assert!(!text.contains(SECTION), "{injection:?} 注入下没有工具也渲染了这一段");
    }
}
