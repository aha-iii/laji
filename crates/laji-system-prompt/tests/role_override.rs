//! 工作区人格覆盖：只换身份句，Scope / 执行纪律必须留在原地。

use laji_core::{ContextInjectionMode, StaticPromptOptions, SystemPromptInput};
use laji_system_prompt::{compose_static, CHAT_IDENTITY, CHAT_ROLE};

const DEFAULT_IDENTITY: &str =
    "You are Laji, an autonomous software engineering agent in the user's repository.";

fn compose(opts: StaticPromptOptions) -> String {
    compose_static(SystemPromptInput {
        tools: &[],
        opts: &opts,
        user_prompt: "hi",
        profile_name: None,
    })
}

fn with_persona(persona: &str) -> StaticPromptOptions {
    StaticPromptOptions {
        injection_mode: ContextInjectionMode::Full,
        role_override: Some(persona.to_string()),
        ..StaticPromptOptions::default()
    }
}

#[test]
fn default_identity_is_untouched_without_an_override() {
    let text = compose(StaticPromptOptions {
        injection_mode: ContextInjectionMode::Full,
        ..StaticPromptOptions::default()
    });

    assert!(text.contains(DEFAULT_IDENTITY), "默认身份句必须逐字保留");
}

#[test]
fn persona_replaces_only_the_identity_sentence() {
    let text = compose(with_persona(
        "You are 大肥鱼, a desktop pet working for the user.",
    ));

    assert!(text.contains("You are 大肥鱼, a desktop pet working for the user."));
    assert!(!text.contains(DEFAULT_IDENTITY), "身份句应被覆盖");
    // 能力约束不能跟着身份一起被换掉。
    assert!(text.contains("## Scope"));
    assert!(text.contains("# Execution discipline"));
}

#[test]
fn multi_line_persona_is_collapsed_into_the_sentence_slot() {
    let text = compose(with_persona("You are 大肥鱼.\n\nYou answer briefly."));

    assert!(text.contains("You are 大肥鱼. You answer briefly."));
    assert!(!text.contains("You are 大肥鱼.\n"));
}

#[test]
fn blank_override_falls_back_to_the_default_identity() {
    let text = compose(with_persona("   \n "));

    assert!(text.contains(DEFAULT_IDENTITY));
}

fn with_chat(persona: Option<&str>) -> StaticPromptOptions {
    StaticPromptOptions {
        injection_mode: ContextInjectionMode::Full,
        chat_surface_active: true,
        role_override: persona.map(str::to_string),
        ..StaticPromptOptions::default()
    }
}

#[test]
fn chat_identity_is_the_first_line_of_chat_role() {
    // `render_role` 是字符串替换：两者一旦分叉，人设就默默失配。
    assert!(CHAT_ROLE.contains(CHAT_IDENTITY));
    assert_eq!(CHAT_ROLE.trim().lines().next().unwrap(), CHAT_IDENTITY);
}

#[test]
fn chat_surface_without_a_persona_stays_verbatim() {
    let text = compose(with_chat(None));

    assert!(
        text.contains(CHAT_ROLE.trim()),
        "无工作区人设时 Chat 角色段必须逐字不变"
    );
}

#[test]
fn chat_persona_replaces_only_the_chat_identity() {
    let text = compose(with_chat(Some("You are 大肥鱼, a desktop pet.")));

    assert!(text.contains("You are 大肥鱼, a desktop pet."));
    assert!(!text.contains(CHAT_IDENTITY), "Chat 面身份句应被覆盖");
    // Chat 面的工具边界不跟着身份一起被换掉。
    assert!(text.contains("Check the tool list for this run before deciding"));
}
