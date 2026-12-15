//! 内置 trusted section 贡献者。

use std::sync::Arc;

use laji_core::{
    ports::system_prompt::PromptSectionContributor, ContextInjectionMode, ContributorTrust,
    SectionSlot, SystemPromptInput, ToolDefinition,
};

use crate::chat_role::{CHAT_IDENTITY, CHAT_ROLE};
use crate::injection;
use crate::registry::PromptSectionRegistry;
use crate::run_shape::{resolve_run_shape, ModeId, SceneId};
use crate::sections::output;
use crate::sections::tools::{
    file_io_section, mcp_config_guidance, tool_inventory, DESKTOP_CONTROL, TOOL_INTENT, MEMORY,
    META, SPAWN, TODOS_AUTO, TODOS_FULL,
};
use crate::sections::{
    chat_tools_section, scheduled_job_section, ASK_MODE, AUTO_MODE, COMMUNICATION, CORRECTIONS,
    DEBUG_MODE, DESTRUCTIVE_ACTIONS, INLINE_MODE, LAZY, MEDIA_CONTEXT, OFF_REPO, OUTPUT_VERBOSITY,
    PLAN_CLARIFY, PLAN_MODE, READONLY_MODE, REASONING, ROLE_AND_METHOD, SUBAGENT, VERSION_CONTROL,
    VISUALIZATIONS, VISUALIZATIONS_CHAT,
};
use crate::sections::{COMMUNICATION_CHAT, CONCLUSION, OUTPUT_VERBOSITY_CHAT, PRODUCT_STANDARDS};

fn has_tool(tools: &[ToolDefinition], name: &str) -> bool {
    tools.iter().any(|t| t.name == name)
}

fn is_chat(input: &SystemPromptInput<'_>) -> bool {
    input.opts.chat_surface_active
}

fn is_code(input: &SystemPromptInput<'_>) -> bool {
    !input.opts.chat_surface_active
}

struct StaticContributor {
    id: &'static str,
    slot: SectionSlot,
    priority: i32,
    applies: fn(&SystemPromptInput<'_>) -> bool,
    render: fn(&SystemPromptInput<'_>) -> Option<String>,
}

impl PromptSectionContributor for StaticContributor {
    fn id(&self) -> &str {
        self.id
    }

    fn slot(&self) -> SectionSlot {
        self.slot
    }

    fn priority(&self) -> i32 {
        self.priority
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        (self.applies)(input)
    }

    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String> {
        (self.render)(input)
    }
}

fn text_media_context(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(MEDIA_CONTEXT.trim().to_string())
}

fn role_chat(input: &SystemPromptInput<'_>) -> Option<String> {
    Some(render_role(
        CHAT_ROLE,
        CHAT_IDENTITY,
        input.opts.role_override.as_deref(),
    ))
}

/// 默认身份句。工作区带人格文件时**只换这一句**：Scope 与执行纪律是能力的一部分，
/// 连着身份一起换掉会让桌宠会话丢掉工具使用约束。
const ROLE_IDENTITY: &str =
    "You are Laji, an autonomous software engineering agent in the user's repository.";

/// 把 `role` 里的身份句 `identity` 换成工作区人格；人格为空白时原文逐字返回。
fn render_role(role: &str, identity: &str, persona: Option<&str>) -> String {
    let text = role.trim();
    let Some(persona) = persona.map(str::trim).filter(|p| !p.is_empty()) else {
        return text.to_string();
    };
    // 身份句占一行：手写的多行人设要压成一段，否则后面的 `## Scope` 被顶到句子中间。
    let one_line = persona.split_whitespace().collect::<Vec<_>>().join(" ");
    text.replace(identity, &one_line)
}

fn role_code(input: &SystemPromptInput<'_>) -> Option<String> {
    Some(render_role(
        ROLE_AND_METHOD,
        ROLE_IDENTITY,
        input.opts.role_override.as_deref(),
    ))
}

fn text_communication(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(COMMUNICATION.trim().to_string())
}

fn text_communication_chat(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(COMMUNICATION_CHAT.trim().to_string())
}

fn text_conclusion(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(CONCLUSION.trim().to_string())
}
fn text_corrections(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(CORRECTIONS.trim().to_string())
}
fn text_destructive(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(DESTRUCTIVE_ACTIONS.trim().to_string())
}
fn text_version_control(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(VERSION_CONTROL.trim().to_string())
}

fn text_verbosity(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(OUTPUT_VERBOSITY.trim().to_string())
}

fn text_verbosity_chat(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(OUTPUT_VERBOSITY_CHAT.trim().to_string())
}

fn text_visualizations(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(VISUALIZATIONS.trim().to_string())
}

fn text_visualizations_chat(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(VISUALIZATIONS_CHAT.trim().to_string())
}

fn text_product_standards(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(PRODUCT_STANDARDS.trim().to_string())
}

fn text_reasoning(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(REASONING.trim().to_string())
}

fn mode_plan(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(PLAN_MODE.trim().to_string())
}

fn mode_plan_clarify(input: &SystemPromptInput<'_>) -> Option<String> {
    if has_tool(input.tools, "builtin:ask_questions") {
        Some(PLAN_CLARIFY.trim().to_string())
    } else {
        None
    }
}

fn mode_readonly(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(READONLY_MODE.trim().to_string())
}

fn mode_ask(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(ASK_MODE.trim().to_string())
}

fn mode_debug(input: &SystemPromptInput<'_>) -> Option<String> {
    if has_tool(input.tools, "builtin:subagent") {
        return Some(DEBUG_MODE.trim().to_string());
    }
    Some(
        DEBUG_MODE
            .trim()
            .lines()
            .filter(|line| !line.contains("`builtin:subagent`"))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn applies_scheduled_job(input: &SystemPromptInput<'_>) -> bool {
    scene_is(input, SceneId::Scheduled)
}

fn mode_scheduled_job(input: &SystemPromptInput<'_>) -> Option<String> {
    let id = input.opts.schedule_job_id.as_deref()?.trim();
    if id.is_empty() {
        return None;
    }
    Some(scheduled_job_section(id))
}

fn mode_auto(_: &SystemPromptInput<'_>) -> Option<String> {
    Some(AUTO_MODE.trim().to_string())
}

struct OutputGuideContributor;

impl PromptSectionContributor for OutputGuideContributor {
    fn varies_with_user_prompt(&self) -> bool {
        true
    }

    fn id(&self) -> &str {
        "builtin:output_guide"
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::OutputGuide
    }

    fn priority(&self) -> i32 {
        0
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        output::resolve_output_style(input.opts, input.user_prompt).is_some()
    }

    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String> {
        let kind = output::resolve_output_style(input.opts, input.user_prompt)?;
        Some(output::output_block(kind).trim().to_string())
    }
}

struct SubagentContributor;

impl PromptSectionContributor for SubagentContributor {
    fn id(&self) -> &str {
        "builtin:subagent"
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::ScenePolicy
    }

    fn priority(&self) -> i32 {
        10
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        scene_is(input, SceneId::Subagent)
    }

    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String> {
        let kind = input.opts.subagent_kind.as_ref()?;
        Some(SUBAGENT.trim().replace("{kind}", subagent_role_label(kind)))
    }
}

/// 内部 subagent 枚举值 → 人类可读角色名（避免把 `explore` 这种内部值直插 prompt）。
fn subagent_role_label(kind: &str) -> &str {
    match kind {
        "explore" => "read-only exploration",
        "general" => "general-purpose",
        other => other,
    }
}

struct McpConfigContributor;

impl PromptSectionContributor for McpConfigContributor {
    fn varies_with_user_prompt(&self) -> bool {
        true
    }

    fn id(&self) -> &str {
        "builtin:mcp_config"
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::ToolsMethod
    }

    fn priority(&self) -> i32 {
        50
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        if !is_code(input) || !has_tool(input.tools, "builtin:write_file") {
            return false;
        }
        let path = laji_core::config_dir().join("mcp-custom.json");
        crate::sections::tools::mcp_config::should_inject_mcp_config_guidance(
            &path,
            input.user_prompt,
        )
    }

    fn render(&self, _input: &SystemPromptInput<'_>) -> Option<String> {
        let path = laji_core::config_dir().join("mcp-custom.json");
        Some(mcp_config_guidance(&path))
    }
}

struct ToolInventoryContributor;

impl PromptSectionContributor for ToolInventoryContributor {
    fn id(&self) -> &str {
        "builtin:tool_inventory"
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::ToolsMethod
    }

    fn priority(&self) -> i32 {
        90
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        is_code(input) && injection::include_tool_name_list(input.opts.injection_mode)
    }

    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String> {
        Some(tool_inventory(input.tools))
    }
}

struct ToolIntentContributor;

impl PromptSectionContributor for ToolIntentContributor {
    fn id(&self) -> &str {
        "builtin:tool_intent"
    }

    fn slot(&self) -> SectionSlot {
        SectionSlot::ToolsMethod
    }

    fn priority(&self) -> i32 {
        89
    }

    fn trust(&self) -> ContributorTrust {
        ContributorTrust::Trusted
    }

    /// 只要有内置工具就成立。**不**挂在 `tool_inventory` 那种 Full 模式条件下：
    /// 默认 `ContextInjectionMode::Lazy`，挂那里则默认压根不渲染。
    fn applies(&self, input: &SystemPromptInput<'_>) -> bool {
        is_code(input) && input.tools.iter().any(|t| t.name.starts_with("builtin:"))
    }

    fn render(&self, _input: &SystemPromptInput<'_>) -> Option<String> {
        Some(TOOL_INTENT.trim().to_string())
    }
}

/// 模式段是否注入：**唯一**判定来源是 [`resolve_run_shape`]。
///
/// 历史上这里是 `applies_plan/readonly/ask/debug/auto` 五个各自重读 bool 的链，
/// 与 `[routes]` 路由构成"双源判定"。现在两者共用同一份判定结果。
fn mode_is(input: &SystemPromptInput<'_>, want: ModeId) -> bool {
    resolve_run_shape(input.opts).mode == want
}

/// 场景段是否注入：同样来自 [`resolve_run_shape`]，不再单独读 bool。
fn scene_is(input: &SystemPromptInput<'_>, want: SceneId) -> bool {
    is_code(input) && resolve_run_shape(input.opts).has(want)
}

fn applies_file_io(input: &SystemPromptInput<'_>) -> bool {
    if !is_code(input) {
        return false;
    }
    let has_side = has_tool(input.tools, "builtin:run_terminal")
        || input.tools.iter().any(|t| t.name.starts_with("mcp:"));
    let has_read_search = has_tool(input.tools, "builtin:read_file")
        || has_tool(input.tools, "builtin:grep")
        || has_tool(input.tools, "builtin:read_tool_artifact");
    has_side && has_read_search
}

fn render_file_io(input: &SystemPromptInput<'_>) -> Option<String> {
    Some(file_io_section(input.opts.confirm_before_edit))
}

/// The tools that can destroy data. `applies` is written against the actual tool set
/// rather than a bare `is_code`, so the predicate stays honest: the final-answer stage
/// runs `is_code` too but has no tools and does not whitelist this slot, and relying on
/// the whitelist to filter would be exactly the "applies() true, slot absent, section
/// silently dropped" pattern the profile catalog was rewritten to eliminate.
fn applies_destructive(input: &SystemPromptInput<'_>) -> bool {
    const MUTATING: [&str; 6] = [
        "builtin:run_terminal",
        "builtin:apply_patch",
        "builtin:write_file",
        "builtin:delete_file",
        "builtin:rename_file",
        "builtin:extract_archive",
    ];
    is_code(input) && MUTATING.iter().any(|t| has_tool(input.tools, t))
}

/// git is reached through the shell, so without `builtin:run_terminal` the section is
/// advice with no available action.
fn applies_version_control(input: &SystemPromptInput<'_>) -> bool {
    is_code(input) && has_tool(input.tools, "builtin:run_terminal")
}

/// `# Task list` 段的可达性条件。
///
/// **两个条件必须同时成立**，且第二个读的是 runtime 传下来同一份 [`HintDecisions`]：
///
/// 1. 工具有 `builtin:update_todos` —— 教模型调一个不在表里的工具是有害的；
/// 2. 裁决说 `prompt_enabled` —— 用户在 `[hints.todos]` 里写了 `off`。
///
/// 两者由 `run_capabilities::resolve_hints` 一次求值、两处消费。历史缺陷（早期在
/// Lazy 下只放行 Auto/Plan，Ask / ReadOnly 握着工具却收不到指引 → 待办卡片一张都
/// 不出现）之所以能发生，正是因为这里曾经自己判断模式、与工具表各判各的。
/// 护栏见 `tests/todos_section.rs`。
fn applies_todos(input: &SystemPromptInput<'_>) -> bool {
    is_code(input)
        && has_tool(input.tools, "builtin:update_todos")
        && input.opts.hints.todos.prompt_enabled
}

/// `# Task list` 段的正文选择。
///
/// 两套文案的差别不是措辞，是**强制程度**：
///
/// - 【简】`auto`（默认）：只约定「几步才建清单」，不要求每步必经 `in_progress`，
///   也不要求关清单必须单独占一轮。后者是 UI 协议（避免结论先于卡片流出），代价是
///   多一次完整的模型往返；短任务里这个代价比省下的规划收益高。
/// - 【全】`always`：完整 UI 协议，逐条命中每个状态的渲染前提。长多步任务、弱模型、
///   需要时间线逐条可读时使用。
///
/// 两者都保留「整份列表重发」与「残留 in_progress 是可见缺陷」这两条硬约束 ——
/// 它们直接决定卡片会不会永远转圈，不属于可放松项。
fn text_todos(input: &SystemPromptInput<'_>) -> Option<String> {
    if input.opts.hints.todos_full_prompt() {
        return Some(TODOS_FULL.trim().to_string());
    }
    let min = input.opts.hints.todos.min_steps.max(2);
    Some(TODOS_AUTO.trim().replace("{min_steps}", &min.to_string()))
}

fn applies_spawn(input: &SystemPromptInput<'_>) -> bool {
    if !is_code(input) {
        return false;
    }
    let lazy = input.opts.injection_mode == ContextInjectionMode::Lazy;
    (has_tool(input.tools, "builtin:subagent") || has_tool(input.tools, "builtin:spawn_subagent"))
        && (!lazy || resolve_run_shape(input.opts).mode == ModeId::Auto)
}

fn applies_memory(input: &SystemPromptInput<'_>) -> bool {
    is_code(input)
        && has_tool(input.tools, "builtin:remember")
        && input.opts.injection_mode != ContextInjectionMode::Lazy
}

fn applies_lazy(input: &SystemPromptInput<'_>) -> bool {
    is_code(input) && input.opts.injection_mode == ContextInjectionMode::Lazy
}

/// 只有桌面之手真在工具表里才渲染。非 macOS、Chat 面、终稿阶段都不满足。
fn applies_desktop_control(input: &SystemPromptInput<'_>) -> bool {
    has_tool(input.tools, "builtin:computer_use")
}

fn applies_meta(input: &SystemPromptInput<'_>) -> bool {
    has_tool(input.tools, "builtin:ask_questions")
}

fn applies_inline(input: &SystemPromptInput<'_>) -> bool {
    scene_is(input, SceneId::Inline)
}

fn applies_off_repo(input: &SystemPromptInput<'_>) -> bool {
    is_code(input) && input.opts.off_repo_prompt_guard
}

/// Chat 面的联网工具说明段；本轮没有联网工具时 render 返回 `None`，段自动消失。
fn render_chat_tools(input: &SystemPromptInput<'_>) -> Option<String> {
    chat_tools_section(input.tools)
}

fn arc_static(c: StaticContributor) -> Arc<dyn PromptSectionContributor> {
    Arc::new(c)
}

/// 注册全部内置 contributors。
pub fn register_builtins(reg: &mut PromptSectionRegistry) {
    let statics = [
        StaticContributor {
            id: "builtin:role_chat",
            slot: SectionSlot::Role,
            priority: 0,
            applies: is_chat,
            render: role_chat,
        },
        StaticContributor {
            id: "builtin:role_code",
            slot: SectionSlot::Role,
            priority: 0,
            applies: is_code,
            render: role_code,
        },
        StaticContributor {
            id: "builtin:communication",
            slot: SectionSlot::Communication,
            priority: 0,
            applies: is_code,
            render: text_communication,
        },
        StaticContributor {
            id: "builtin:communication_chat",
            slot: SectionSlot::Communication,
            priority: 0,
            applies: is_chat,
            render: text_communication_chat,
        },
        // The reply-format rule is surface- and stage-independent: it rides the
        // communication slot at priority 5 (right after the reply *basics*) but is
        // `applies: |_| true` and whitelisted by every profile — including
        // `code_tool_loop` and `chat_zero_tool`. Being its own contributor is what makes
        // it hot-pluggable: an overlay TOML can `contributors_remove` just this one
        // without touching tone, length or scenario guides.
        StaticContributor {
            id: "builtin:conclusion",
            slot: SectionSlot::Communication,
            priority: 5,
            applies: |_| true,
            render: text_conclusion,
        },
        // Like `builtin:conclusion`: a reply-behaviour rule, not a tone or length rule,
        // so it belongs on every surface and in every stage — including the tool loop,
        // where being wrong mid-investigation is the common case. Whitelisted by all four
        // profile kinds; its slot is `communication`, which every one of them allows.
        StaticContributor {
            id: "builtin:corrections",
            slot: SectionSlot::Communication,
            priority: 10,
            applies: |_| true,
            render: text_corrections,
        },
        // 压缩会把远端图降级成一行占位符。没有这条，模型会把「标记」读成「图没了」，
        // 对用户说「你贴的截图被压缩丢弃了，我看不到」——文件其实还在 workspace 里。
        // 与 corrections 同理，属于回复行为约束，因此全场景在册。
        StaticContributor {
            id: "builtin:media_context",
            slot: SectionSlot::Communication,
            priority: 12,
            applies: |_| true,
            render: text_media_context,
        },
        StaticContributor {
            id: "builtin:verbosity",
            slot: SectionSlot::Verbosity,
            priority: 0,
            applies: is_code,
            render: text_verbosity,
        },
        StaticContributor {
            id: "builtin:verbosity_chat",
            slot: SectionSlot::Verbosity,
            priority: 0,
            applies: is_chat,
            render: text_verbosity_chat,
        },
        // Media choice rides the verbosity slot so no `SectionSlot` variant is needed,
        // but renders as its own `# Visualizations` section. Priority sits between
        // `# Output verbosity` (0) and `# Product standards` (10).
        //
        // `applies` is plain `is_code` — deliberately **not** narrowed by scene. The
        // sections that point here (`# Communication`, `# Output verbosity`) are also
        // is_code, so all three always travel together and no cross-reference can
        // dangle. Inline runs are not a conflict either: `# Inline edit` scopes itself
        // to a minimal selection change, which never meets the "three or more steps"
        // threshold in the first place.
        StaticContributor {
            id: "builtin:visualizations",
            slot: SectionSlot::Verbosity,
            priority: 5,
            applies: is_code,
            render: text_visualizations,
        },
        StaticContributor {
            id: "builtin:visualizations_chat",
            slot: SectionSlot::Verbosity,
            priority: 5,
            applies: is_chat,
            render: text_visualizations_chat,
        },
        StaticContributor {
            id: "builtin:product_standards",
            slot: SectionSlot::Verbosity,
            priority: 10,
            applies: |_| true,
            render: text_product_standards,
        },
        // Loads everywhere, like `builtin:conclusion`: the thought-stream rules are not
        // code-specific, and the section's cross-references were pruned to match
        // (see `sections/reasoning.rs`). Narrowing this back to `is_code` would silently
        // drop the section from the chat surface and from `code_user_final`.
        StaticContributor {
            id: "builtin:reasoning",
            slot: SectionSlot::Reasoning,
            priority: 0,
            applies: |_| true,
            render: text_reasoning,
        },
        StaticContributor {
            id: "builtin:mode_plan",
            slot: SectionSlot::Mode,
            priority: 0,
            applies: |i| mode_is(i, ModeId::Plan),
            render: mode_plan,
        },
        StaticContributor {
            id: "builtin:mode_plan_clarify",
            slot: SectionSlot::Mode,
            priority: 10,
            applies: |i| mode_is(i, ModeId::Plan),
            render: mode_plan_clarify,
        },
        StaticContributor {
            id: "builtin:mode_scheduled_job",
            slot: SectionSlot::Mode,
            priority: 20,
            applies: applies_scheduled_job,
            render: mode_scheduled_job,
        },
        StaticContributor {
            id: "builtin:mode_readonly",
            slot: SectionSlot::Mode,
            priority: 0,
            applies: |i| mode_is(i, ModeId::Readonly),
            render: mode_readonly,
        },
        StaticContributor {
            id: "builtin:mode_ask",
            slot: SectionSlot::Mode,
            priority: 0,
            applies: |i| mode_is(i, ModeId::Ask),
            render: mode_ask,
        },
        StaticContributor {
            id: "builtin:mode_debug",
            slot: SectionSlot::Mode,
            priority: 0,
            applies: |i| mode_is(i, ModeId::Debug),
            render: mode_debug,
        },
        StaticContributor {
            id: "builtin:mode_auto",
            slot: SectionSlot::Mode,
            priority: 0,
            applies: |i| mode_is(i, ModeId::Auto),
            render: mode_auto,
        },
        StaticContributor {
            id: "builtin:meta_tools",
            slot: SectionSlot::ToolsMethod,
            priority: 0,
            applies: applies_meta,
            render: |_| Some(META.trim().to_string()),
        },
        StaticContributor {
            id: "builtin:inline_mode",
            slot: SectionSlot::ScenePolicy,
            priority: 20,
            applies: applies_inline,
            render: |_| Some(INLINE_MODE.trim().to_string()),
        },
        StaticContributor {
            id: "builtin:off_repo_guard",
            slot: SectionSlot::ScenePolicy,
            priority: 30,
            applies: applies_off_repo,
            render: |_| Some(OFF_REPO.trim().to_string()),
        },
        // Chat 面是本轮"你确实有联网工具"的**唯一**正面证据：Chat 面不加载
        // `# Available tools`，而 slim_tool_schema 会把工具 description 抹掉，
        // 所以模型只剩 `# Role` 里那句否定句可依。段内容只点名真实存在的工具，
        // 没有联网工具时整段不渲染（见 `chat_tools_section`）。
        //
        // 刻意挂在 **Role** 槽（不是 ScenePolicy）：要纠正的假先验就在 Role 段里，
        // 把相反的正面证据放在它下面，比放在提示词末尾（ScenePolicy 是倒数第三槽）
        // 更容易压住那句话。
        StaticContributor {
            id: "builtin:chat_tools",
            slot: SectionSlot::Role,
            priority: 5,
            applies: is_chat,
            render: render_chat_tools,
        },
        StaticContributor {
            id: "builtin:destructive",
            slot: SectionSlot::ToolsMethod,
            priority: 5,
            applies: applies_destructive,
            render: text_destructive,
        },
        StaticContributor {
            id: "builtin:file_io",
            slot: SectionSlot::ToolsMethod,
            priority: 10,
            applies: applies_file_io,
            render: render_file_io,
        },
        StaticContributor {
            id: "builtin:version_control",
            slot: SectionSlot::ToolsMethod,
            priority: 15,
            applies: applies_version_control,
            render: text_version_control,
        },
        StaticContributor {
            id: "builtin:todos",
            slot: SectionSlot::ToolsMethod,
            priority: 20,
            applies: applies_todos,
            render: text_todos,
        },
        StaticContributor {
            id: "builtin:spawn",
            slot: SectionSlot::ToolsMethod,
            priority: 30,
            applies: applies_spawn,
            render: |_| Some(SPAWN.trim().to_string()),
        },
        StaticContributor {
            id: "builtin:memory_tool",
            slot: SectionSlot::ToolsMethod,
            priority: 40,
            applies: applies_memory,
            render: |_| Some(MEMORY.trim().to_string()),
        },
        StaticContributor {
            id: "builtin:desktop_control",
            slot: SectionSlot::ToolsMethod,
            priority: 45,
            applies: applies_desktop_control,
            render: |_| Some(DESKTOP_CONTROL.trim().to_string()),
        },
        StaticContributor {
            id: "builtin:lazy_context",
            slot: SectionSlot::ToolsMethod,
            priority: 80,
            applies: applies_lazy,
            render: |_| Some(LAZY.trim().to_string()),
        },
    ];

    for c in statics {
        reg.register_builtin(arc_static(c));
    }
    reg.register_builtin(Arc::new(OutputGuideContributor));
    reg.register_builtin(Arc::new(SubagentContributor));
    reg.register_builtin(Arc::new(McpConfigContributor));
    reg.register_builtin(Arc::new(ToolInventoryContributor));
    reg.register_builtin(Arc::new(ToolIntentContributor));
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::StaticPromptOptions;

    use crate::compose_static;

    #[test]
    fn profile_chat_keeps_reply_format_and_omits_auto_mode() {
        let opts = StaticPromptOptions {
            chat_surface_active: true,
            ..Default::default()
        };
        let s = compose_static(SystemPromptInput {
            tools: &[],
            opts: &opts,
            user_prompt: "Redis 怎么选",
            profile_name: None,
        });
        assert!(s.contains("helpful assistant"));
        assert!(s.contains("Conversational, direct replies"));
        assert!(s.contains("# Product standards"));
        // Reply format is deliberately global — the zero-tool surface is not exempt.
        assert!(s.contains("# Final answers"));
        assert!(s.contains("# Reasoning (internal thought stream)"));
        // ...while the coding-only manuals still are.
        assert!(!s.contains("# Mode: Auto"));
        assert!(!s.contains("# Execution discipline"));
    }

    #[test]
    fn profile_readonly_injects_readonly_mode() {
        let opts = StaticPromptOptions {
            approval_mode: laji_core::ApprovalMode::ReadOnly,
            ..Default::default()
        };
        let s = compose_static(SystemPromptInput {
            tools: &[],
            opts: &opts,
            user_prompt: "explain mermaid",
            profile_name: None,
        });
        assert!(s.contains("# Mode: Read-only"));
    }
}
