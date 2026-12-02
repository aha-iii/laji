//! `# Task list` 段与 `builtin:update_todos` 的一致性护栏。
//!
//! 历史背景：工具与提示词段曾经**各自判断**要不要生效 —— 工具按
//! `session_tools_from(plan || auto)` 放行，提示词按 `injection_mode` 判断。结果
//! Ask / ReadOnly 的 run 手里握着工具却收不到一句「该用它」，模型不调用，时间线上
//! 就没有 `update_todos` 行，待办卡片一张都不出现。
//!
//! 现在两边都读同一个 [`laji_core::HintDecisions`]（`[hints.todos]` → `resolve_hints`
//! → 工具表 + 提示词）。本文件钉住的是**这份一致性本身**，而不是某一种模式的巧合。
//!
//! 三条不变式：
//! 1. 工具有 `builtin:update_todos` ⇒ 提示词必须有 `# Task list`（反之亦然，因为
//!    `applies_todos` 同时要求两者）。
//! 2. `off` 档必须同时撤掉两者。
//! 3. `auto` 档不得再要求「关清单必须单独一轮」—— 那是 `always` 档才付得起的开销。

use laji_core::{
    ApprovalMode, ContextInjectionMode, HintDecisions, HintMode, HintsSection, StaticPromptOptions,
    SystemPromptInput, TodosHintSection, ToolDefinition, ToolKind,
};
use laji_system_prompt::PromptProfileCatalog;

fn tool(name: &str, kind: ToolKind) -> ToolDefinition {
    ToolDefinition {
        name: name.into(),
        description: String::new(),
        parameters_schema: serde_json::json!({}),
        kind,
    }
}

fn tools() -> Vec<ToolDefinition> {
    vec![
        tool("builtin:read_file", ToolKind::ReadOnly),
        tool("builtin:grep", ToolKind::ReadOnly),
        tool("builtin:apply_patch", ToolKind::Write),
        tool("builtin:update_todos", ToolKind::ReadOnly),
        tool("builtin:ask_questions", ToolKind::ReadOnly),
    ]
}

fn tools_without_todos() -> Vec<ToolDefinition> {
    tools()
        .into_iter()
        .filter(|t| t.name != "builtin:update_todos")
        .collect()
}

fn hint_cfg(mode: HintMode, min_steps: u8) -> HintsSection {
    HintsSection {
        todos: TodosHintSection { mode, min_steps },
    }
}

fn prompt_with(
    mode: ApprovalMode,
    injection: ContextInjectionMode,
    hints: HintDecisions,
    defs: &[ToolDefinition],
) -> String {
    let opts = StaticPromptOptions {
        approval_mode: mode,
        injection_mode: injection,
        hints,
        ..StaticPromptOptions::default()
    };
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

fn prompt(mode: ApprovalMode, injection: ContextInjectionMode) -> String {
    // 默认档 = auto（与 `[hints.todos]` 缺省一致）。
    prompt_with(mode, injection, HintDecisions::default(), &tools())
}

const MODES: [ApprovalMode; 5] = [
    ApprovalMode::Ask,
    ApprovalMode::Auto,
    ApprovalMode::ReadOnly,
    ApprovalMode::Plan,
    ApprovalMode::Debug,
];

/// 不变式 1：工具有 ⇒ 提示词有，与审批模式、注入模式都无关。
#[test]
fn every_mode_with_the_tool_gets_the_task_list_section() {
    for mode in MODES {
        for injection in [ContextInjectionMode::Lazy, ContextInjectionMode::Full] {
            let text = prompt(mode, injection);
            assert!(
                text.contains("# Task list"),
                "mode {mode:?} with {injection:?} injection holds builtin:update_todos but has no `# Task list` section"
            );
            assert!(
                text.contains("builtin:update_todos"),
                "mode {mode:?} with {injection:?} injection: the section must name the tool"
            );
        }
    }
}

/// 不变式 2（正向）：工具不在表里时不得出现该段，避免教模型调一个不存在的工具。
#[test]
fn section_is_absent_without_the_tool() {
    let text = prompt_with(
        ApprovalMode::Auto,
        ContextInjectionMode::Full,
        HintDecisions::default(),
        &tools_without_todos(),
    );
    assert!(!text.contains("# Task list"));
}

/// 不变式 2（配置侧）：`off` 档撤掉提示词段。
///
/// 工具侧由 `run_capabilities::resolve_run_tools` 读同一份裁决完成；本测试只覆盖提示词
/// 这一半，另一半见 `laji-runtime` 的 `hints_off_drops_the_todos_tool`。
#[test]
fn off_mode_drops_the_section_even_when_the_tool_is_present() {
    let hints = HintDecisions::resolve(&hint_cfg(HintMode::Off, 3), false);
    let text = prompt_with(
        ApprovalMode::Auto,
        ContextInjectionMode::Full,
        hints,
        &tools(),
    );
    assert!(
        !text.contains("# Task list"),
        "`[hints.todos] mode = \"off\"` must not render the task list section"
    );
}

/// 不变式 3：`auto` 档不要求「关清单单独一轮」，门槛按 `min_steps` 写入正文；
/// 但**必须**含轻量的逐步上报纪律（禁止 pending→completed 跳步），否则时间线
/// 无法标注每个任务的开始边界（2026-10-25 起 auto 也强制此条）。
#[test]
fn auto_mode_uses_the_cheap_contract_and_honours_min_steps() {
    let hints = HintDecisions::resolve(&hint_cfg(HintMode::Auto, 4), false);
    let text = prompt_with(
        ApprovalMode::Auto,
        ContextInjectionMode::Full,
        hints,
        &tools(),
    );
    assert!(text.contains("# Task list"));
    assert!(
        text.contains("4 or more distinct steps"),
        "auto mode must interpolate min_steps into the section, got:\n{text}"
    );
    assert!(
        !text.contains("Never put that closing call in the same turn"),
        "auto mode must NOT force a separate closing turn — that is the paid `always` contract"
    );
    // 轻量逐步纪律：措辞与 `always` 档的完整协议句（"Every step MUST pass through"）区分开。
    assert!(
        text.contains("must not jump from `pending` straight to `completed`"),
        "auto mode must forbid pending→completed jumps (timeline start markers depend on it)"
    );
    assert!(
        !text.contains("Every step MUST pass through `in_progress`"),
        "auto mode must stay on the soft phrasing, not the `always` full-protocol sentence"
    );
    // 硬约束两档都在：整份重发 + 不得留下悬空 in_progress。
    assert!(text.contains("send the whole list"));
    assert!(text.contains("`in_progress`"));
}

/// `always` 档保留完整 UI 协议（回归保护：别在简化时把完整档也改瘦了）。
#[test]
fn always_mode_keeps_the_full_ui_contract() {
    let hints = HintDecisions::resolve(&hint_cfg(HintMode::Always, 3), false);
    let text = prompt_with(
        ApprovalMode::Auto,
        ContextInjectionMode::Full,
        hints,
        &tools(),
    );
    assert!(text.contains("Never put that closing call in the same turn"));
    assert!(text.contains("Every step MUST pass through `in_progress`"));
}

/// 专家 allowlist 点名 `builtin:update_todos` 时，即使配置是 `off` 也必须两半都在。
#[test]
fn allowlist_pin_keeps_tool_and_section_under_off() {
    let hints = HintDecisions::resolve(&hint_cfg(HintMode::Off, 3), true);
    assert!(hints.todos_tool_allowed && hints.todos.prompt_enabled);
    let text = prompt_with(
        ApprovalMode::Auto,
        ContextInjectionMode::Full,
        hints,
        &tools(),
    );
    assert!(
        text.contains("# Task list"),
        "an expert that pins the tool must keep its guidance"
    );
}
