//! Static system prompt 组装契约（与 dynamic 上下文注入分离）。

use crate::{ApprovalMode, ContextInjectionMode, ToolDefinition};

/// 固定槽位顺序；Composer 按此序拼接 section。
///
/// 这里**没有** reply-language 槽：语言指引由 `laji-context` 在 append 阶段注入
/// （`reply_language.rs` → `static_parts`），而不是由 profile 声明一个槽位。此前保留了
/// 一个 `ReplyLanguage` 变体与解析分支，但零 profile 声明、零 contributor —— 同一件事
/// 的两套机制，正是本项目一直在消除的那类双源。删除后，陈旧 overlay 若仍写
/// `slots = ["reply_language"]` 会在加载期直接报 `UnknownSlot`，而不是被静默忽略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SectionSlot {
    Role,
    Communication,
    Verbosity,
    Reasoning,
    Mode,
    OutputGuide,
    ScenePolicy,
    ToolsMethod,
    Extension,
}

impl SectionSlot {
    pub const CANONICAL_ORDER: &'static [SectionSlot] = &[
        SectionSlot::Role,
        SectionSlot::Communication,
        SectionSlot::Verbosity,
        SectionSlot::Reasoning,
        SectionSlot::Mode,
        SectionSlot::OutputGuide,
        SectionSlot::ScenePolicy,
        SectionSlot::ToolsMethod,
        SectionSlot::Extension,
    ];
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContributorTrust {
    Trusted,
    Extension { plugin_id: String },
}

/// Static system prompt 的 Run 级开关（映射自 `laji-context` 的 `PromptOptions`）。
///
/// **模式只有一份表示**：[`StaticPromptOptions::approval_mode`]。
///
/// 历史上这里并列了 `plan_mode/debug_mode/ask_mode/readonly_mode/auto_mode` 五个布尔，
/// 由 runtime 从 `ApprovalMode` 投影而来。该投影是有损的 —— 「`ApprovalMode::Plan` +
/// 无人值守定时任务」会让五个全为 `false`，prompt 侧因此只能靠 `ModeId::Fallback`
/// 伪模式兜底，而兜底段自称的权限又与 `laji-policy` 实际执行的不一致（缺陷 A#14）。
/// 现在直接承载枚举，投影与伪模式一并消失：**有几种模式就有几种取值，不多不少**。
///
/// 注意：`ask_mode` 之类的派生判断一律走
/// [`laji_system_prompt::run_shape::resolve_run_shape`]，不要在本结构上做模式分支。
#[derive(Debug, Clone, Default)]
pub struct StaticPromptOptions {
    pub approval_mode: ApprovalMode,
    pub inline_mode: bool,
    pub subagent_kind: Option<String>,
    pub off_repo_prompt_guard: bool,
    pub composer_inference: bool,
    pub injection_mode: ContextInjectionMode,
    /// Chat / Creative 零工具面。
    pub chat_surface_active: bool,
    /// 桌面无人值守定时任务 id。
    pub schedule_job_id: Option<String>,
    /// `[context].confirm_before_edit`：写工具前要求 Page/Cite 覆盖。
    pub confirm_before_edit: bool,
    /// 行为提示裁决（todo 等）。
    ///
    /// 与 `resolve_run_tools` **同一份**裁决由 runtime 传入，不在提示词侧重新读配置：
    /// 两处各自判断是历史缺陷「有工具没指引 / 有指引没工具」的来源。
    /// `Default` = `auto`（与 `[hints.todos]` 缺省一致），便于测试与老调用点。
    pub hints: crate::domain::hint::HintDecisions,
    /// 工作区级人格：只换身份句，Scope / 执行纪律逐字保留。
    ///
    /// 来源 `{workspace}/.laji/pet-persona.md`（桌宠写自己工作区）。为 `None` 时输出
    /// 与历史逐字一致，golden 测试因此不受影响。
    pub role_override: Option<String>,
}

/// 插件 manifest `profiles` 字段与 builtin.toml  profile 名对齐（非路由 SSOT）。
///
/// 这里**没有** `CodeDefault`：路由 SSOT 已删掉 `default` 与 `code_default`，
/// 保留一个指向不存在 profile 的变体只会让"漏配"重新变得合法。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PromptProfileId {
    ChatZeroTool,
    Plan,
    CodeReadonly,
    CodeAsk,
    CodeDebug,
    CodeAuto,
}

impl PromptProfileId {
    pub fn parse_name(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "chat_zero_tool" | "chat" => Some(Self::ChatZeroTool),
            "plan" => Some(Self::Plan),
            "code_readonly" | "readonly" => Some(Self::CodeReadonly),
            "code_ask" | "ask" => Some(Self::CodeAsk),
            "code_debug" | "debug" => Some(Self::CodeDebug),
            "code_auto" | "auto" => Some(Self::CodeAuto),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ChatZeroTool => "chat_zero_tool",
            Self::Plan => "plan",
            Self::CodeReadonly => "code_readonly",
            Self::CodeAsk => "code_ask",
            Self::CodeDebug => "code_debug",
            Self::CodeAuto => "code_auto",
        }
    }
}

/// Static system 组装输入（不含 workspace dynamic 段）。
#[derive(Debug, Clone, Copy)]
pub struct SystemPromptInput<'a> {
    pub tools: &'a [ToolDefinition],
    pub opts: &'a StaticPromptOptions,
    pub user_prompt: &'a str,
    /// `None` 时 Composer 用 catalog `[routes]` 解析；测试可显式指定 profile 名。
    pub profile_name: Option<&'a str>,
}
