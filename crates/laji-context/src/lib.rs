//! # laji-context
//!
//! 组装 Run 首轮 `messages` 的 **上下文引擎**：把规则、仓库骨架、附件、检索片段按
//! 分层预算装进 system prompt。
//!
//! | 层 | 内容 | 来源 | 预算键 |
//! |----|------|------|--------|
//! | L0 Laji 规则 | `{workspace}/.laji/rules/*.{md,mdc}` | [`rules`] | `rules_tokens` |
//! | L0 环境 | workspace 根、git 分支、顶层目录、git 工作树状态 | [`snapshot`]、[`git_state`] | `snapshot_entries`、`git_status_lines` |
//! | L1 repo map | 文件 → 顶层符号签名（由 index crate 渲染，调用方经 [`ContextSources`] 传入） | 调用方 | `repo_map_tokens` |
//! | L2 显式附件 | `ContextHints.explicit_paths` 内容 | [`attachments`] | `attachments_tokens` / `attachment_file_tokens` |
//! | L2 编辑器选区 | `ContextHints.selections` 全文（空文本时按行范围读盘） | [`selections`] | `selection_tokens` |
//! | L2 打开文件 | `ContextHints.open_files` 的骨架（头部 + 签名行） | [`open_files`] | `open_files_tokens` |
//! | L2 诊断 | `ContextHints.diagnostics`（IDE Problems） | [`diagnostics`] | `diagnostics_tokens` |
//! | L2 终端 | `ContextHints.terminals`（集成终端 cwd / 最近命令） | [`terminal`] | `terminal_tokens` |
//! | L3 检索片段 | 按 user prompt 预检索的代码块（调用方传入） | 调用方 | `snippets_tokens` / `snippet_count` |
//! | L4 历史摘要 | 对话压缩产物（runtime `compaction`），本 crate 只提供预算 | — | `history_summary_tokens` |
//!
//! 各层先受自身上限约束，再由 [`BudgetAllocator`] 按 L0 → L3 顺序从总预算扣减；
//! 超出部分降级为「仅列路径 / 省略」并明确标注，引导模型按需用工具读取。
//!
//! 本 crate **不依赖** index crate（该 crate 已不再被任何 crate 引用）：repo map 与片段
//! 以字符串 / 结构体形式注入，仓库检索由 `builtin:grep` 在模型侧按需发起，
//! 保持 Domain 层无 IO 依赖。

pub mod attachments;
pub mod breakdown;
pub mod budget;
mod builtin_skills;
mod chat_surface;
pub mod context_ref;
pub mod diagnostics;
pub mod envelope;
pub mod experts;
pub mod explicit_refs;
pub mod folder_refs;
pub mod git_state;
pub mod injection;
pub mod media_plane;
pub mod memory;
pub mod meter;
pub mod open_files;
pub mod persona;
pub mod plugin_layers;
pub mod prompts;
pub mod reply_language;
pub mod rules;
pub mod selections;
pub mod session_memory;
pub mod skills;
pub mod slim_tools;
pub mod snapshot;
mod static_prompt;
pub mod terminal;
pub mod text;

use std::path::{Path, PathBuf};

use std::sync::Arc;

use laji_core::{
    ApprovalMode, ChatMessage, ContextInjectionMode, Role, SystemPromptComposerPort,
    SystemPromptInput, ToolDefinition,
};

pub use breakdown::ContextBreakdown;
pub use budget::{BudgetAllocator, ContextBudget, CHARS_PER_TOKEN};
pub use chat_surface::{
    hints_request_workspace_context, is_media_only_turn, ChatSurfacePolicy, CHAT_ROLE,
};
pub use context_ref::{
    extract_prompt_context_refs, normalize_explicit_paths, ContextRef, WIRE_RANGE_PREFIX,
    WIRE_SYMBOL_PREFIX,
};
pub use diagnostics::Diagnostic;
pub use envelope::{
    append_recitation, context_blocks, context_delta, context_reuse_blocks, context_sections,
    drop_sections, is_dynamic_context_message, is_memory_context_header, is_recitation_message,
    is_revocable_header, recalled_tag, strip_dynamic_context_prefix, strip_recitation,
    strip_recitation_tail, supersede_recalled_blocks, tagged_recalled_blocks, PromptEnvelope,
    DYNAMIC_CONTEXT_PREFIX, RECITATION_PREFIX,
};
pub use injection::{
    include_tool_name_list, should_bind_repo_map, should_bind_session_memory, should_bind_snippets,
    skip_query_refine_llm,
};
pub use meter::{
    compaction_decision, dynamic_context_revision, effective_context_window, history_layer_tokens,
    measure, omit_dynamic_context_messages, relocate_dynamic_context_to_tail,
    split_envelope_layers, surface_revision, tool_schema_fingerprint, CompactionDecision,
    CompactionReason, CompactionThresholds, ProviderBaseline, TokenMeterInput, TokenMeterReading,
};
pub use reply_language::{resolve as resolve_reply_language, ReplyLanguage};
pub use rules::{load_rules_with_options, RulesLoadOptions};
pub use selections::Selection;
pub use slim_tools::slim_tool_definitions;
pub use terminal::TerminalState;
pub use text::{clip_chars, truncate_chars};

/// 与 Run 模式相关的 system prompt 开关；由 runtime 按 `ApprovalMode` / 子 agent 类别设置。
#[derive(Clone)]
pub struct PromptOptions {
    /// **本 Run 实际生效的审批模式**（唯一模式来源）。
    ///
    /// runtime 传入时已经完成全部降级决策（例如「Plan + 无人值守定时任务 → Auto」），
    /// 因此下游任何地方都不需要、也不允许再把它投影成一组布尔。历史缺陷 A#14 就是
    /// 「Plan + 无人值守」被投影成全 false，导致 prompt 端与 policy 端对同一 Run
    /// 得出相反权限。
    pub approval_mode: ApprovalMode,
    /// Inline Edit（RUN_MODE_INLINE）：只改选区，小步快返。
    pub inline_mode: bool,
    /// 本 Run 是子 agent（`explore` / `general`）：提示它只回答被委派的任务并以摘要收尾。
    pub subagent_kind: Option<String>,
    /// 全局记忆文件路径；`None` = 不读（测试 / 显式关闭）。runtime 传 `core::memory::global_memory_path()`。
    pub global_memory: Option<PathBuf>,
    /// capability preset：过滤注入的技能目录。
    pub skill_preset: Option<laji_core::ResolvedPreset>,
    /// User-visible reply language (resolved in [`build_initial_messages`] when left default).
    pub reply_language: ReplyLanguage,
    /// 将 dynamic 上下文放入首条 `[Context]` user（利于 prompt cache）；false = 全部进 system。
    pub envelope_dynamic_as_first_user: bool,
    /// lazy：不预灌 repo map/snippets；规则路径懒加载；不写工具名重复列表。
    pub injection_mode: ContextInjectionMode,
    /// Chat / Creative 工具面：薄 prompt 与省略 workspace/rules/memory。
    pub chat_policy: ChatSurfacePolicy,
    /// 伙伴面：用 [`laji_system_prompt::companion`] 的整份词面替换 static 段，并跳过
    /// workspace / rules / memory / expert / skills 注入（Pet 目录里这些都没有意义）。
    ///
    /// 与 `chat_policy` 的区别是**两个独立开关**：Chat 面是"薄词面 + 零工具"，
    /// 桌宠是"整合词面 + 白名单工具"，不能复用同一个布尔。
    pub companion_surface: bool,
    /// Code 面检测到 off-repo 意图但未 auto 到 Chat 时，追加禁止搜仓库的 prompt 段。
    pub off_repo_prompt_guard: bool,
    /// Per-run expert selection; default Registry = global active.
    pub expert: laji_core::ExpertSelection,
    /// 专家 `skills` 过滤；`ExpertSelection::Id` 时由 runtime 注入。
    pub expert_skill_filter: laji_expert::ExpertSkillFilter,
    /// Vision 多模态；`None` = 不 resolve media（测试 / 旧路径）。
    pub media_plane: Option<media_plane::MediaPlaneOptions>,
    /// 可选：带插件 section 的 Composer；`None` = 内置 `laji_system_prompt::default_composer()`。
    pub system_prompt_composer: Option<Arc<dyn SystemPromptComposerPort>>,
    /// 桌面定时任务 id；非空 = 无人值守 job（无 ask_questions）。
    pub schedule_job_id: Option<String>,
    /// 写类工具前要求目标 path 已有 Page/Cite（与 runtime write_guard 一致）。
    pub confirm_before_edit: bool,
    /// 行为提示裁决（todo 等）。runtime 传入的是**工具表那份的同一个值**，
    /// 提示词侧不再自行读配置 —— 否则「有工具没指引」会再次出现。
    pub hints: laji_core::HintDecisions,
    /// Composer「记忆」档位：只影响 `# Memory` 段的注入（写入侧由 runtime 工具表把门）。
    pub memory_mode: laji_core::MemoryMode,
}

impl Default for PromptOptions {
    fn default() -> Self {
        Self {
            approval_mode: ApprovalMode::default(),
            inline_mode: false,
            subagent_kind: None,
            global_memory: None,
            skill_preset: None,
            reply_language: ReplyLanguage::En,
            envelope_dynamic_as_first_user: true,
            injection_mode: ContextInjectionMode::Lazy,
            chat_policy: ChatSurfacePolicy::inactive(),
            companion_surface: false,
            off_repo_prompt_guard: false,
            expert: laji_core::ExpertSelection::Registry,
            expert_skill_filter: laji_expert::ExpertSkillFilter::Inherit,
            media_plane: None,
            system_prompt_composer: None,
            schedule_job_id: None,
            confirm_before_edit: false,
            hints: laji_core::HintDecisions::default(),
            memory_mode: laji_core::MemoryMode::default(),
        }
    }
}

/// Plan 模式下模型输出中计划段的标题；runtime 据此提取 `PlanProposed.plan_markdown`。
pub const PLAN_HEADING: &str = "## Plan";

/// IDE/CLI 传入的轻量上下文提示。
#[derive(Debug, Clone, Default)]
pub struct ContextHints {
    /// 编辑器中打开的文件（注入骨架，受 `open_files_tokens` 约束）。
    pub open_files: Vec<String>,
    /// 用户显式 `@` / `--file` 附上的路径（在预算内注入内容）。
    pub explicit_paths: Vec<String>,
    /// 结构化引用（如 `@Folder`）；由 [`normalize_explicit_paths`] 从 `explicit_paths` 拆分。
    pub context_refs: Vec<ContextRef>,
    /// 编辑器选区（整段注入，受 `selection_tokens` 约束）。
    pub selections: Vec<Selection>,
    /// IDE Problems 诊断（受 `diagnostics_tokens` 约束）。
    pub diagnostics: Vec<Diagnostic>,
    /// 集成终端快照（受 `terminal_tokens` 约束）。
    pub terminals: Vec<TerminalState>,
    /// VS Code IDE 桥 URL（LSP definition/references）；空 = 无桥接。
    pub ide_bridge_url: String,
    /// Client UI locale (BCP 47, e.g. `zh-CN`, `en-US`)；空 = 仅按 user prompt 推断。
    pub ui_locale: String,
    /// Vision 附件（`ContextHints.media`）；图片不走 L2 文本注入。
    pub media: Vec<laji_core::MediaHint>,
}

/// 由调用方（runtime）从索引取得的派生上下文；无索引时保持默认（空）。
#[derive(Debug, Clone, Default)]
pub struct ContextSources {
    /// Filled by the text renderer from the same bytes that enter the prompt.
    pub attachment_versions: laji_core::ports::checkpoint::AttachmentVersions,
    /// 已按 `repo_map_chars` 预算渲染好的仓库骨架；空 = 不注入。
    pub repo_map: String,
    /// 首轮预检索片段（按相关度降序）；本 crate 再按 `snippets_chars` 截断。
    pub snippets: Vec<Snippet>,
    /// 同 workspace 最近 session 摘要（跨 Agent）；runtime 从 store 加载。
    pub session_summaries: Vec<laji_core::WorkspaceSessionSummary>,
    /// 续聊时排除当前 session_root，避免与 `parent_run_id` history 重复。
    pub exclude_session_root: Option<String>,
    /// Memory V2 预格式化段（runtime 注入）；有则跳过 legacy markdown 读取。
    pub formatted_memory: Option<String>,
    /// The active store is authoritative, including empty or timed-out recall.
    pub memory_is_authoritative: bool,
    /// ExtensionRegistry 渲染的 plugin context layers。
    pub plugin_context: Option<String>,
    /// `@Folder` 目录骨架（index `folder_map` 或 fallback）；空 = 不注入。
    pub folder_context: Option<String>,
    /// `@symbol` / `@Code` 显式引用块（runtime 绑定）。
    pub explicit_context: Option<String>,
    /// Archive/Binary 等媒体元数据（Media Plane）。
    pub media_metadata_lines: Vec<String>,
}

/// 一段检索命中的代码。
#[derive(Debug, Clone)]
pub struct Snippet {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub symbol: Option<String>,
    pub text: String,
}

/// 构造 static + dynamic 信封。stable 内容在前、易变内容在后。
pub fn build_prompt_envelope(
    workspace: &Path,
    hints: &ContextHints,
    tools: &[ToolDefinition],
    budget: &ContextBudget,
    sources: &ContextSources,
    opts: &PromptOptions,
    user_prompt: &str,
    profile_name: Option<&str>,
) -> PromptEnvelope {
    let mut static_parts: Vec<String> = Vec::new();
    let mut dynamic_parts: Vec<String> = Vec::new();
    let mut alloc = BudgetAllocator::new(budget.total_chars);
    let chat = opts.chat_policy.active;
    let companion = opts.companion_surface;

    let mut static_opts = static_prompt::static_prompt_options(opts);
    // 工作区人格：桌宠把它写在自己工作区里，只换身份句（见 `persona` 模块）。
    //
    // 两个面都要读：桌宠的闲聊轮会被意图路由判成 Chat 面（general/off_repo →
    // zero tool surface），而桌宠几乎全是闲聊——只在 Code 面注入等于人设永远不生效。
    // 安全性靠来源限定：只有 Pet 工作区（`%APPDATA%/Laji Agent/Pet`）写到这个文件，
    // 常规项目工作区读不到内容，身份句逐字不变（golden 快照继续守门）。
    // 伙伴面（`companion`）自己在下面整份读人设，这里不重复读。
    if !companion && static_opts.role_override.is_none() {
        static_opts.role_override = persona::workspace_persona(workspace);
    }
    let sp_input = SystemPromptInput {
        tools,
        opts: &static_opts,
        user_prompt,
        profile_name,
    };
    // 伙伴面：**整份**词面由 `laji_system_prompt::companion` 产出，不经过 profile / slot /
    // contributor 组装，也不接受插件 section。它要的是「一只宠物」，不是「某个面 + 一句人设」。
    let mut companion_now: Option<String> = None;
    let static_text = if companion {
        let persona_text = persona::workspace_persona(workspace);
        // 「现在」放到 dynamic_parts 而非 static_text：避免 `HH:MM` 每分钟变化击穿静态 system prompt 缓存。
        let now_local = {
            use chrono::{Datelike, Local, Timelike};
            let n = Local::now();
            const WD: [&str; 7] = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
            format!(
                "{} 年 {} 月 {} 日 {} {:02}:{:02}",
                n.year(),
                n.month(),
                n.day(),
                WD[n.weekday().num_days_from_monday() as usize],
                n.hour(),
                n.minute()
            )
        };
        companion_now = Some(now_local);
        laji_system_prompt::compose_companion(laji_system_prompt::CompanionPromptInput {
            tools,
            persona: persona_text.as_deref(),
            approval_mode: opts.approval_mode,
            now_local: None,
        })
    } else {
        let (stable, selected) = if let Some(composer) = &opts.system_prompt_composer {
            composer.compose_envelope(sp_input)
        } else {
            laji_core::SystemPromptComposerPort::compose_envelope(
                &laji_system_prompt::default_composer(),
                sp_input,
            )
        };
        if !selected.is_empty() {
            dynamic_parts.push(selected);
        }
        stable
    };
    static_parts.push(static_text);
    if let Some(now_local) = companion_now {
        dynamic_parts.push(format!("# 现在\n{now_local}"));
    }

    if !opts.chat_policy.should_omit_environment(hints) && !companion {
        let env_minimal = opts.injection_mode == ContextInjectionMode::Lazy || chat;
        dynamic_parts.push(snapshot::environment_section(
            workspace,
            budget.snapshot_entries,
            env_minimal,
        ));
    }

    // L0 规则：仅 `{workspace}/.laji/rules/`（不读 Cursor / AGENTS.md）。
    let cap = alloc.grant(budget.rules_chars);
    if cap > 0 && !companion {
        let remaining = cap;
        if !(chat && opts.chat_policy.omit_project_rules) && remaining > 64 {
            let rule_opts = rules::RulesLoadOptions {
                mode: opts.injection_mode,
                seed_paths: &hints.rule_seed_paths(),
            };
            if let Some(rules) = rules::load_rules_with_options(workspace, remaining, rule_opts) {
                alloc.charge_str(&rules);
                static_parts.push(format!("# Laji rules\n\n{rules}"));
            }
        }
    }

    // L0 记忆
    //
    // 优先级：runtime 组装好的召回段（唯一实现：`MemoryRecallBackend::format_section`）
    // → `full` 模式才回落读 markdown 文件。`recall` / `minimal` 不读文件：markdown 是
    // 导出视图不是注入源（`docs/design/memory-architecture-review.md` §4 L4）。
    if !(chat && opts.chat_policy.omit_memory) && opts.memory_mode.injects() {
        let mut cap = alloc.grant(budget.memory_chars);
        if sources.memory_is_authoritative {
            if let Some(global) = opts.global_memory.as_deref()
                .and_then(|path| memory::global_memory_section(path, cap))
            {
                cap = cap.saturating_sub(global.chars().count() + 2);
                alloc.charge_str(&global);
                dynamic_parts.push(global);
            }
        }
        if cap > 0 {
            if let Some(pre) = sources.formatted_memory.as_ref().filter(|s| !s.is_empty()) {
                let text = if sources.memory_is_authoritative {
                    envelope::fit_memory_sections(pre, cap)
                } else {
                    truncate_chars(pre, cap, "… (memory truncated: context budget)")
                };
                if !text.is_empty() {
                    alloc.charge_str(&text);
                    dynamic_parts.push(text);
                }
            } else if !sources.memory_is_authoritative {
                // 最后一道兼底：召回（含 pinned 兼底）整段没有产出时才读整份 markdown。
                // 首选路径始终是 `formatted_memory`（按查询 + pinned 组装），文件只是兼底：
                // 少了它，召回一旦超时就会让用户确认过的事实整段消失。
                if let Some(mem) =
                    memory::memory_section(workspace, opts.global_memory.as_deref(), cap)
                {
                    alloc.charge_str(&mem);
                    dynamic_parts.push(mem);
                }
            }
        }
    }

    // Plugin context layers（ExtensionRegistry 优先于 legacy 文件扫描）
    // 伙伴面不注入：词面要独立，插件层是"入口场景"的补充说明，塞进来会把宠物重新拖回应用语境。
    let cap = alloc.grant(budget.memory_chars / 2);
    if cap > 0 && !companion {
        if let Some(layers) = sources
            .plugin_context
            .as_ref()
            .filter(|s| !s.is_empty())
            .cloned()
            .or_else(|| plugin_layers::load_plugin_context_layers(cap))
        {
            alloc.charge_str(&layers);
            dynamic_parts.push(format!("# Plugin context\n\n{layers}"));
        }
    } else if sources
        .plugin_context
        .as_ref()
        .is_some_and(|s| !s.is_empty())
    {
        // 总预算已耗尽：显式标注，不静默丢弃（模型必须知道自己少了什么）。
        dynamic_parts.push(plugin_context_omitted_notice());
    }

    // 共享状态注入：当前**没有任何推闸实现**（曾经那套「共享黑板」已移除——它与
    // 子任务结论经由工具返回值回流的方式重复）。
    //
    // 推闸框架本身保留：将来若出现「每轮都必须可见、且有硬预算」的状态，应实现
    // `laji_core::PushGate`，并把产物放进 `recitation_text` —— 它落在**消息序列末尾**，
    // 吃近因优势，且因为处于 KV-cache 前缀之外，每轮变化不会打断上游缓存。
    // 详见 `envelope` 模块文档。
    let recitation_text = String::new();

    // Expert: registry = enabled catalog; explicit ids = per-run selection
    // (team ids → full lead playbook, plain experts → delegate-when catalog); single id = full persona.
    // 伙伴面跳过：专家人格会盖掉宠物身份，而宠物本来就是"一个固定角色"。
    let cap = alloc.grant(budget.rules_chars / 3);
    if cap > 0 && !companion {
        let can_delegate = tools.iter().any(|tool| tool.name == "builtin:subagent");
        match &opts.expert {
            laji_core::ExpertSelection::Registry if can_delegate => {
                if let Some(catalog) =
                    experts::load_enabled_expert_catalog(cap, opts.chat_policy.active)
                {
                    alloc.charge_str(&catalog);
                    static_parts.push(format!("# Enabled experts\n\n{catalog}"));
                }
            }
            laji_core::ExpertSelection::Ids(ids) if can_delegate => {
                if let Some(selection) =
                    experts::load_expert_selection_for_ids(ids, cap, opts.chat_policy.active)
                {
                    alloc.charge_str(&selection);
                    static_parts.push(format!("# Selected experts and teams\n\n{selection}"));
                }
            }
            laji_core::ExpertSelection::Id(_) => {
                if let Some(expert) = experts::load_expert_prompt(&opts.expert, cap) {
                    alloc.charge_str(&expert);
                    static_parts.push(format!("# Expert persona\n\n{expert}"));
                }
            }
            _ => {}
        }
    }

    // L0 技能目录：lazy 默认不预灌；Expert Id 模式始终注入专家声明的 skills 元数据。
    //
    // 「Lazy 不预灌」是省流默认值，不是门控：用户显式勾选（composer 的 `skill:<name>`
    // → `ContextRef::Skill`）是他当次请求的一部分，必须注入 —— 技能装在工作区还是全局
    // 目录都不影响。其余门控（专家 `skills` 名单 / `DenyAll`、preset 白名单）照旧生效。
    let selected_skills: Vec<String> = hints
        .skill_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let user_selected_skills = !selected_skills.is_empty();
    let expert_forces_skills = matches!(
        opts.expert_skill_filter,
        laji_expert::ExpertSkillFilter::Allowlist(_)
    ) || matches!(opts.expert, laji_core::ExpertSelection::Id(_));
    let inject_skills = opts.injection_mode != ContextInjectionMode::Lazy
        || expert_forces_skills
        || user_selected_skills;
    if !companion
        && !matches!(
            opts.expert_skill_filter,
            laji_expert::ExpertSkillFilter::DenyAll
        )
    {
        let cap = alloc.grant(budget.rules_chars / 4);
        if cap > 0 {
            let catalog = if inject_skills {
                let active_skills: Option<Vec<String>> = match &opts.expert_skill_filter {
                    laji_expert::ExpertSkillFilter::Allowlist(ids) => Some(ids.clone()),
                    laji_expert::ExpertSkillFilter::Inherit => {
                        if selected_skills.is_empty() {
                            None
                        } else {
                            Some(selected_skills.clone())
                        }
                    }
                    laji_expert::ExpertSkillFilter::DenyAll => None,
                };
                skills::load_skills_catalog(
                    workspace,
                    cap,
                    opts.skill_preset.as_ref(),
                    active_skills.as_deref(),
                )
            } else {
                skills::load_builtin_skills_catalog(cap)
            };
            if let Some(skills) = catalog {
                alloc.charge_str(&skills);
                static_parts.push(format!("# Available skills\n\n{skills}"));
            }
        } else if user_selected_skills {
            // 勾选是用户当次请求的一部分：技能层没预算时也不允许整段静默消失。
            // 同一条原则见上面的 plugin context 兜底。
            static_parts.push(skills_budget_exhausted_notice(&selected_skills));
        }
    }

    dynamic_parts.push(opts.reply_language.guidance().trim().to_string());

    // L0 跨 Agent session 摘要。伙伴面不再整段跳过：桌宠的语义记忆库靠 `builtin:remember`
    // 与归纳作业慢慢长（现场实测 Pet 工作区一条都没长出来），而「记得昨天」只能靠会话摘要
    // —— 它每轮终态自动写入，不依赖模型主动记。之前这句 `!companion` 把宠物唯一的跨会话
    // 记忆整段删掉了，用户看到的就是「昨天说的啥被我尾巴扫没了」。
    if opts.memory_mode.injects() && !sources.session_summaries.is_empty() {
        let cap = alloc.grant(budget.session_memory_chars);
        if cap > 0 {
            // 两套渲染：工程面要 status / files / session_root 这些坐标，伙伴面只要
            // 「什么时候聊了什么」，否则她会把会话 id 念给用户听。
            let section = if companion {
                session_memory::companion_history_section(
                    &sources.session_summaries,
                    sources.exclude_session_root.as_deref(),
                    cap,
                )
            } else {
                session_memory::session_history_section(
                    &sources.session_summaries,
                    sources.exclude_session_root.as_deref(),
                    cap,
                )
            };
            if let Some(section) = section {
                alloc.charge_str(&section);
                dynamic_parts.push(section);
            }
        }
    }

    // 仓库/工作区上下文（repo map、snippets、open files …）：伙伴面整段跳过 ——
    // Pet 目录里没有仓库，注入一坨空骨架只会让宠物以为自己在工程现场。
    if !companion {
        append_workspace_context(
            &mut dynamic_parts,
            &mut alloc,
            tools,
            hints,
            sources,
            budget,
            opts.injection_mode,
        );
    }

    // L2 显式附件（文本；图片由 Media Plane 处理）
    if !hints.explicit_paths.is_empty() {
        let cap = alloc.grant(budget.attachments_total_chars);
        let text = attachments::render_with_versions(
            workspace,
            &hints.explicit_paths,
            budget.attachment_file_chars,
            cap,
            &sources.attachment_versions,
        );
        alloc.charge_str(&text);
        dynamic_parts.push(text);
    }

    if !sources.media_metadata_lines.is_empty() {
        let cap = alloc.grant(budget.attachments_total_chars);
        if cap > 0 {
            let body = sources.media_metadata_lines.join("\n");
            let text = truncate_chars(
                &format!("# Media attachments\n{body}"),
                cap,
                "… (media metadata truncated)",
            );
            alloc.charge_str(&text);
            dynamic_parts.push(text);
        }
    }

    if let Some(ref folder) = sources.folder_context {
        if !folder.is_empty() {
            let cap = alloc.grant(budget.attachments_total_chars);
            if cap > 0 {
                let text = truncate_chars(folder, cap, "… (folder context truncated)");
                alloc.charge_str(&text);
                dynamic_parts.push(text);
            }
        }
    }

    if let Some(ref explicit) = sources.explicit_context {
        if !explicit.is_empty() {
            let cap = alloc.grant(budget.attachments_total_chars);
            if cap > 0 {
                let text = truncate_chars(explicit, cap, "… (explicit @ context truncated)");
                alloc.charge_str(&text);
                dynamic_parts.push(text);
            }
        }
    }

    if !hints.selections.is_empty() {
        let cap = alloc.grant(budget.selections_chars);
        let text = selections::render_with_versions(
            workspace,
            &hints.selections,
            cap,
            &sources.attachment_versions,
        );
        alloc.charge_str(&text);
        dynamic_parts.push(text);
    }

    if !hints.open_files.is_empty() {
        let cap = if opts.injection_mode == ContextInjectionMode::Lazy {
            0
        } else {
            alloc.grant(budget.open_files_chars)
        };
        let text = open_files::render(workspace, &hints.open_files, cap);
        if !text.is_empty() {
            alloc.charge_str(&text);
            dynamic_parts.push(text);
        }
    }

    if !hints.diagnostics.is_empty() {
        let cap = alloc.grant(budget.diagnostics_chars);
        let text = diagnostics::render(workspace, &hints.diagnostics, cap);
        if !text.is_empty() {
            alloc.charge_str(&text);
            dynamic_parts.push(text);
        }
    }

    if !hints.terminals.is_empty() {
        let cap = alloc.grant(budget.terminal_chars);
        let text = terminal::render(&hints.terminals, cap);
        if !text.is_empty() {
            alloc.charge_str(&text);
            dynamic_parts.push(text);
        }
    }

    if opts.injection_mode != ContextInjectionMode::Lazy {
        if let Some(git) = git_state::git_state_section(workspace, budget.git_status_lines) {
            alloc.charge_str(&git);
            dynamic_parts.push(git);
        }
    }

    PromptEnvelope {
        static_text: static_parts.join("\n\n"),
        dynamic_text: dynamic_parts.join("\n\n"),
        recitation_text,
    }
}

/// 构造 system 段（static + dynamic 合并；兼容旧调用方与测试）。
pub fn build_system_prompt(
    workspace: &Path,
    hints: &ContextHints,
    tools: &[ToolDefinition],
    budget: &ContextBudget,
    sources: &ContextSources,
    opts: &PromptOptions,
    user_prompt: &str,
) -> String {
    build_prompt_envelope(
        workspace,
        hints,
        tools,
        budget,
        sources,
        opts,
        user_prompt,
        None,
    )
    .joined()
}

/// Run 首轮 messages：`system` + 父 Run 历史（若有）+ `user`。
///
/// 历史中的 system 消息被丢弃并以本次重新生成的 system 取代——规则与目录快照
/// 应反映当前状态而非父 Run 当时的状态。
#[allow(clippy::too_many_arguments)]
pub fn build_initial_messages(
    workspace: &Path,
    user_prompt: &str,
    hints: &ContextHints,
    tools: &[ToolDefinition],
    history: &[ChatMessage],
    budget: &ContextBudget,
    sources: &ContextSources,
    opts: &PromptOptions,
) -> Vec<ChatMessage> {
    let mut opts = opts.clone();
    let mut hints = hints.clone();
    let mut sources = sources.clone();
    let ui = hints.ui_locale.trim();
    opts.reply_language =
        reply_language::resolve(user_prompt, if ui.is_empty() { None } else { Some(ui) });

    let (user_text, media_parts) = if let Some(mp) = &opts.media_plane {
        let (bundle, stripped) =
            media_plane::resolve_media_for_run(workspace, &hints, user_prompt, mp);
        hints.explicit_paths = bundle.text_paths;
        sources.media_metadata_lines = bundle.metadata_lines;
        (stripped, bundle.inline_parts)
    } else {
        (user_prompt.to_string(), Vec::new())
    };

    let envelope = build_prompt_envelope(
        workspace, &hints, tools, budget, &sources, &opts, &user_text, None,
    );
    let mut out = Vec::with_capacity(history.len() + 4);
    if opts.envelope_dynamic_as_first_user {
        out.push(ChatMessage::system(envelope.static_text));
        if !envelope.dynamic_text.is_empty() {
            out.push(ChatMessage::user(format!(
                "{DYNAMIC_CONTEXT_PREFIX}{}",
                envelope.dynamic_text
            )));
        }
    } else {
        out.push(ChatMessage::system(envelope.joined()));
    }
    let mut history = history.to_vec();
    // 历史里的图片会逐轮重放（`run_messages` → `build_initial_messages` → 请求体）。
    // 任何一种 provider 不接受的格式（旧版存下的 svg 等）都会让本轮 400，而 400
    // 不改变历史，于是下一轮照样 400——整个会话就此永久失败。发送前把非法 part
    // 降级成一行文本，已污染的会话才能自愈。
    laji_media::sanitize_history_images(&mut history);
    out.extend(history.iter().filter(|m| m.role != Role::System).cloned());
    out.push(if media_parts.is_empty() {
        ChatMessage::user(user_text)
    } else {
        ChatMessage::user_with_media(user_text, media_parts)
    });
    out
}

/// 文本 → token 粗算：**按字符类别加权**，不是 `bytes / 4`。
///
/// 为什么必须分类：Rust 的 `str::len()` 是**字节数**。中文一个字 3 字节，按
/// `bytes/4` 折算只有 0.75 token/字；而主流 BPE（cl100k / o200k / DeepSeek）对
/// 中文常见字约 1–1.5 token/字 —— 中文会话被系统性**低估约 2 倍**，压缩判据于是
/// 永远「还早」，最后只能靠网关 400 兜底强制压。英文/代码场景旧口径基本准确，
/// 所以不能整体调常数，只能按字符类别分开算。
///
/// 权重：ASCII 4 字符/token（代码与英文实测）；CJK 1 token/字（宁可略保守，
/// 早压一点点，也不要溢出）；其它 Unicode（emoji、带音标拉丁等）0.6 token/字符。
///
/// 偏差靠 `ProviderBaseline`（上一轮真实 `input_tokens`）继续校准，见 `meter`。
pub fn estimate_tokens(text: &str) -> u32 {
    if text.is_empty() {
        return 0;
    }
    let (mut ascii, mut cjk, mut other) = (0u32, 0u32, 0u32);
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else if is_cjk(ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    let tokens = ascii.div_ceil(CHARS_PER_TOKEN as u32) + cjk + (other * 3).div_ceil(5);
    tokens.max(1)
}

/// CJK 及全角标点范围（汉字、假名、谚文、CJK 标点、全角符号）。
fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3000..=0x303F      // CJK 标点（。、「」等）
        | 0x3040..=0x30FF    // 平假名 / 片假名
        | 0x3400..=0x4DBF    // 汉字扩展 A
        | 0x4E00..=0x9FFF    // 汉字基本区
        | 0xAC00..=0xD7AF    // 谚文音节
        | 0xF900..=0xFAFF    // 汉字兼容区
        | 0xFF00..=0xFF65    // 全角 ASCII / 标点
        | 0x20000..=0x2FA1F  // 汉字扩展 B–F、兼容补充
    )
}

/// 一组消息的粗算 token 数（正文 + tool call 参数）。
/// Static profile：工具环（无 Communication/Verbosity 终稿段）。
pub const PROMPT_PROFILE_TOOL_LOOP: &str = "code_tool_loop";
/// Static profile：纯文本终局（给用户看的格式 + 短 Role）。
pub const PROMPT_PROFILE_USER_FINAL: &str = "code_user_final";

/// 按 profile 重建 envelope 的 static 段（含 L0 rules 等，与首轮一致）。
pub fn envelope_static_text_for_profile(
    workspace: &Path,
    hints: &ContextHints,
    tools: &[ToolDefinition],
    budget: &ContextBudget,
    sources: &ContextSources,
    opts: &PromptOptions,
    user_prompt: &str,
    profile_name: &str,
) -> String {
    build_prompt_envelope(
        workspace,
        hints,
        tools,
        budget,
        sources,
        opts,
        user_prompt,
        Some(profile_name),
    )
    .static_text
}

/// 仅替换 model 请求副本中的 system 正文（store 内 messages 不变）。
pub fn patch_system_message_profile(
    messages: &mut [ChatMessage],
    workspace: &Path,
    hints: &ContextHints,
    tools: &[ToolDefinition],
    budget: &ContextBudget,
    sources: &ContextSources,
    opts: &PromptOptions,
    user_prompt: &str,
    profile_name: &str,
) {
    let Some(first) = messages.first_mut() else {
        return;
    };
    if first.role != Role::System {
        return;
    }
    first.content = envelope_static_text_for_profile(
        workspace,
        hints,
        tools,
        budget,
        sources,
        opts,
        user_prompt,
        profile_name,
    );
}

/// 一组消息的粗算 token 数：正文 + **推理正文** + tool call 名/参数 + **Image parts**。
///
/// `reasoning_content` 必须计入：thinking 模式下它要随 assistant 消息回传给网关
/// （见 `laji_core::ChatMessage::reasoning_content` 的协议注释），属于真实发送量。
/// 早先只算 `content` + `tool_calls`，判据系统性低估（本机实测：某请求正文 234K 字符、
/// 推理 303K 字符却被完全忽略），压缩阈值与 breakdown 都因此偏松。
///
/// `parts` 里的 Image 也必须计入：一张桌面截图在真实请求里是 1–2K token，早先按 0
/// 算，于是「图多文本少」的会话永远不触发压缩，直到网关 400 才强制压到
/// `keep_recent=1`，用户看到的就是截图被无声丢弃。
pub fn estimate_messages_tokens(messages: &[ChatMessage]) -> u32 {
    messages
        .iter()
        .map(|m| {
            let mut n = estimate_tokens(&m.content);
            if let Some(rc) = m.reasoning_content.as_deref() {
                n += estimate_tokens(rc);
            }
            if let Some(tcs) = &m.tool_calls {
                for tc in tcs {
                    n += estimate_tokens(&tc.arguments_json) + estimate_tokens(&tc.name);
                }
            }
            n += laji_media::image_tokens_in(&m.parts);
            n + 4 // 角色与分隔符开销
        })
        .sum()
}

/// 一组消息里 Image parts 的 token 合计（用于 breakdown 展示与日志）。
pub fn messages_image_tokens(messages: &[ChatMessage]) -> u32 {
    messages
        .iter()
        .map(|m| laji_media::image_tokens_in(&m.parts))
        .sum()
}

fn tools_include(tools: &[ToolDefinition], name: &str) -> bool {
    tools.iter().any(|t| t.name == name)
}

fn normalize_repo_map_body(repo_map: &str) -> &str {
    let t = repo_map.trim();
    t.strip_prefix("# Repository map")
        .map(str::trim)
        .unwrap_or(t)
}

fn append_workspace_context(
    dynamic_parts: &mut Vec<String>,
    alloc: &mut BudgetAllocator,
    tools: &[ToolDefinition],
    hints: &ContextHints,
    sources: &ContextSources,
    budget: &ContextBudget,
    injection_mode: ContextInjectionMode,
) {
    // 仓库检索能力由 `builtin:grep`（ripgrep 子进程）提供；代码索引下线后不再有
    // codebase_search / find_symbol。
    let has_search = tools_include(tools, "builtin:grep");
    let map_raw = sources.repo_map.trim();
    let has_map = !map_raw.is_empty() && injection::should_bind_repo_map(injection_mode, hints);
    let has_snippets =
        !sources.snippets.is_empty() && injection::should_bind_snippets(injection_mode, hints);
    if !has_search && !has_map && !has_snippets {
        return;
    }

    let mut section = String::from("# Workspace context\n");
    if has_search {
        // 不叫 "Capabilities"：模型（实测 deepseek-flash）会把这三条检索指引当成本轮全部工具，
        // 进而声称「没有 read_file / apply_patch」拒绝动手。真实工具表以 tools schema 为准。
        section.push_str("\n## Repository search\n");
        section.push_str(prompts::tools::WORKSPACE_CAPABILITIES);
        if !section.ends_with('\n') {
            section.push('\n');
        }
    }
    if has_map {
        section.push_str("\n## Repository map\n");
        let cap = alloc.grant(budget.repo_map_chars);
        if cap > 0 {
            let body = normalize_repo_map_body(map_raw);
            let piece = truncate_chars(body, cap, "… (repo map truncated: context budget)");
            alloc.charge_str(&piece);
            section.push_str(&piece);
            if !piece.ends_with('\n') {
                section.push('\n');
            }
        } else {
            // 总预算已被更高优先级的层吃光。**显式**标注，不静默丢弃——
            // 模型必须知道自己「少了什么」，否则会把「没有上下文」误当成「没有这类信息」。
            section.push_str("… (repo map omitted: context budget exhausted by higher layers)\n");
        }
    }
    if has_snippets {
        section.push_str("\n## Pre-fetched snippets\n");
        let cap = alloc.grant(budget.snippets_chars);
        if cap > 0 {
            let body = render_snippets_body(&sources.snippets, budget.snippet_count, cap);
            if !body.is_empty() {
                alloc.charge_str(&body);
                section.push_str(&body);
            }
        } else {
            section.push_str("… (snippets omitted: context budget exhausted by higher layers)\n");
        }
    }
    dynamic_parts.push(section);
}

fn render_snippets_body(snippets: &[Snippet], max_count: usize, cap: usize) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for (shown, s) in snippets.iter().take(max_count.max(1)).enumerate() {
        let header = format!(
            "\n## `{}:{}-{}`{}\n",
            s.path,
            s.start_line,
            s.end_line,
            s.symbol
                .as_deref()
                .map(|n| format!(" — {n}"))
                .unwrap_or_default()
        );
        let body: String = s
            .text
            .lines()
            .enumerate()
            .map(|(i, l)| format!("{}|{l}\n", s.start_line as usize + i))
            .collect();
        let block_len = header.chars().count() + body.chars().count();
        if used + block_len > cap {
            if shown == 0 {
                out.push_str(&format!(
                    "\n- `{}:{}-{}` (budget exhausted; read on demand)\n",
                    s.path, s.start_line, s.end_line
                ));
            } else {
                out.push_str("\n… (more snippets omitted: context budget)\n");
            }
            break;
        }
        out.push_str(&header);
        out.push_str(&body);
        used += block_len;
    }
    out
}

fn render_snippets(snippets: &[Snippet], max_count: usize, cap: usize) -> String {
    const LEGACY_HEADER: &str =
        "# Code likely relevant to the task (pre-retrieved from the index; verify before relying on it)\n";
    let body_cap = cap.saturating_sub(LEGACY_HEADER.len());
    let mut out = String::from(LEGACY_HEADER);
    out.push_str(&render_snippets_body(snippets, max_count, body_cap));
    out
}

// 裁剪实现已收敛到 `crate::text`（唯一实现，字符口径 + 边界安全）。
// 曾在此处的私有副本因「判定用字节、切取用字符」出现过预算静默失效，勿再就地重写。

/// Plugin context 段因总预算耗尽被整段省略时的显式说明。
fn plugin_context_omitted_notice() -> String {
    "# Plugin context\n… (omitted: context budget exhausted before plugin layers)".to_string()
}

/// 勾选了技能、但技能层拿到的预算为 0 时的兜底说明。
///
/// 目录本身（name + description + 路径）没预算写了，但「用户点名了这几个技能」这件事
/// 属于当次请求语义，必须留下痕迹 —— 否则模型会把勾选当成没发生。
fn skills_budget_exhausted_notice(names: &[String]) -> String {
    format!(
        "# Available skills\n\nThe user selected these skills for this run: {}. The skills catalog was omitted because its context budget is zero, so the `SKILL.md` entries are not listed here. Tell the user the selection was dropped for budget reasons, and read the file under the global skills dir (`<config_dir>/skills/<name>/SKILL.md`) or the workspace `.laji/skills/<name>/SKILL.md` when the task needs it.\n",
        names.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snippet(path: &str, text: &str) -> Snippet {
        Snippet {
            path: path.into(),
            start_line: 10,
            end_line: 12,
            symbol: Some("thing".into()),
            text: text.into(),
        }
    }

    #[test]
    fn history_drops_system_and_keeps_order() {
        let tmp = tempfile::tempdir().unwrap();
        let history = vec![
            ChatMessage::system("old"),
            ChatMessage::user("q1"),
            ChatMessage::assistant("a1"),
        ];
        let msgs = build_initial_messages(
            tmp.path(),
            "q2",
            &ContextHints::default(),
            &[],
            &history,
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
        );
        assert_eq!(msgs[0].role, Role::System);
        assert_ne!(msgs[0].content, "old");
        assert!(msgs.iter().any(|m| m.content == "q1"));
        assert_eq!(msgs.last().unwrap().content, "q2");
    }

    #[test]
    fn lazy_default_skips_repo_map_and_snippets_even_when_sources_present() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/run.md"), "always run tests").unwrap();
        let sources = ContextSources {
            repo_map: "# Repository map\nsrc/lib.rs\n  1: fn main".into(),
            snippets: vec![snippet("src/lib.rs", "fn main() {}\nfoo\nbar")],
            ..Default::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &sources,
            &PromptOptions::default(),
            "",
        );
        assert!(s.contains("always run tests"));
        assert!(!s.contains("# Workspace context"));
        assert!(!s.contains("## Pre-fetched snippets"));
        assert!(s.contains(prompts::LAZY.trim().split('\n').next().unwrap()));
    }

    #[test]
    fn full_mode_injects_rules_snapshot_repo_map_and_snippets() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/run.md"), "always run tests").unwrap();
        std::fs::create_dir(tmp.path().join("src")).unwrap();
        let sources = ContextSources {
            repo_map: "# Repository map\nsrc/lib.rs\n  1: fn main".into(),
            snippets: vec![snippet("src/lib.rs", "fn main() {}\nfoo\nbar")],
            ..Default::default()
        };
        let budget = ContextBudget {
            repo_map_chars: 8_000,
            snippets_chars: 8_000,
            snippet_count: 8,
            ..ContextBudget::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &budget,
            &sources,
            &PromptOptions {
                injection_mode: ContextInjectionMode::Full,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(s.contains("always run tests"));
        assert!(s.contains("src/"));
        assert!(s.contains("# Workspace context"));
        assert!(s.contains("## Repository map"));
        assert!(s.contains("## Pre-fetched snippets"));
        assert!(s.contains("10|fn main() {}"));
        assert!(s.find("# Laji rules").unwrap() < s.find("# Workspace context").unwrap());
        assert!(
            !s.contains("# Finding code"),
            "index guidance is under Workspace context, not a standalone section"
        );
        assert!(!s.contains("# Mode: Plan") && !s.contains("# Task list"));
    }

    /// 共享状态推闸已全部移除：不注入 `ContextSources` 时 recitation 通道必须为空。
    /// 框架仍保留（`PushGate` / `recitation_text`），以便将来接入别的推闸。
    #[test]
    fn no_push_gate_means_empty_recitation() {
        let ws = tempfile::tempdir().unwrap();
        let env = build_prompt_envelope(
            ws.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "q",
            None,
        );
        assert!(env.recitation_text.is_empty());
    }

    #[test]
    fn laji_rules_injected_agents_md_ignored() {
        let ws = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(ws.path().join(".laji/rules")).unwrap();
        std::fs::write(ws.path().join(".laji/rules/user.md"), "reply in zh-CN").unwrap();
        std::fs::write(ws.path().join("AGENTS.md"), "always run tests").unwrap();

        let s = build_system_prompt(
            ws.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        assert!(s.contains("# Laji rules"));
        assert!(s.contains("reply in zh-CN"));
        assert!(!s.contains("always run tests"));
        assert!(s.contains("# Product standards"));
    }

    #[test]
    fn meta_tools_guidance_when_ask_questions_available() {
        let tmp = tempfile::tempdir().unwrap();
        let tools = vec![ToolDefinition {
            name: "builtin:ask_questions".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        }];
        let auto = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                approval_mode: ApprovalMode::Auto,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(auto.contains("builtin:ask_questions"));
        assert!(auto.contains("Clarifying & Plan (meta tools)"));

        let plan = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                approval_mode: ApprovalMode::Plan,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(plan.contains("Clarifying before the plan"));
        assert!(plan.contains("ask preferences first"));
    }

    #[test]
    fn estimate_counts_reasoning_content() {
        // 推理正文必须计入：thinking 模式下它随 assistant 消息回传，是真实发送量。
        let bare = vec![laji_core::ChatMessage::assistant("answer")];
        let with_reasoning =
            vec![laji_core::ChatMessage::assistant("answer").with_reasoning("x".repeat(400))];
        let delta = estimate_messages_tokens(&with_reasoning) - estimate_messages_tokens(&bare);
        assert_eq!(delta, 400u32.div_ceil(CHARS_PER_TOKEN as u32));
    }

    #[test]
    fn file_io_guidance_when_run_terminal_and_read_tools_present() {
        let tmp = tempfile::tempdir().unwrap();
        let tools = vec![
            ToolDefinition {
                name: "builtin:read_file".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: laji_core::ToolKind::ReadOnly,
            },
            ToolDefinition {
                name: "builtin:run_terminal".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: laji_core::ToolKind::Execute,
            },
        ];
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        assert!(s.contains("# File I/O"));
        assert!(s.contains("Prefer first-class file tools"));
        assert!(s.contains("the host rejects read-source-into-scratch"));
        assert!(!s.contains("# Edit guard"));
    }

    #[test]
    fn workspace_persona_replaces_the_default_identity_sentence() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        std::fs::write(
            tmp.path().join(".laji/pet-persona.md"),
            "You are 大肥鱼，用户桌面上的桌宠。\n",
        )
        .unwrap();
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        assert!(s.contains("You are 大肥鱼，用户桌面上的桌宠。"), "{s}");
        assert!(
            !s.contains("You are Laji, an autonomous software engineering agent"),
            "身份句应被工作区人格覆盖: {s}"
        );
        // 能力约束不能跟着身份一起消失。
        assert!(s.contains("# Execution discipline"));
    }

    #[test]
    fn workspace_persona_also_applies_on_the_chat_surface() {
        // 桌宠的闲聊轮被意图路由判成 Chat 面（general/off_repo → zero tool surface）。
        // 只在 Code 面注入人设，等于桌宠几乎永远用不上自己的人格。
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        std::fs::write(
            tmp.path().join(".laji/pet-persona.md"),
            "You are 大肥鱼，用户桌面上的桌宠。\n",
        )
        .unwrap();
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                chat_policy: ChatSurfacePolicy::for_zero_tool_surface(
                    &laji_core::ChatSurfaceSection::default(),
                ),
                ..PromptOptions::default()
            },
            "",
        );
        assert!(s.contains("You are 大肥鱼，用户桌面上的桌宠。"), "{s}");
        assert!(
            !s.contains("You are Laji, a helpful assistant"),
            "Chat 面身份句应被工作区人格覆盖: {s}"
        );
        // Chat 面的工具边界不能跟着身份一起换掉（能力断言已改为可判定的指令）。
        assert!(
            s.contains(
                "Check the tool list for this run before deciding what you cannot do"
            ),
            "{s}"
        );
    }

    #[test]
    fn edit_guard_injected_when_confirm_before_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let tools = vec![
            ToolDefinition {
                name: "builtin:read_file".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: laji_core::ToolKind::ReadOnly,
            },
            ToolDefinition {
                name: "builtin:run_terminal".into(),
                description: String::new(),
                parameters_schema: serde_json::json!({}),
                kind: laji_core::ToolKind::Execute,
            },
        ];
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                confirm_before_edit: true,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(s.contains("# Edit guard"));
    }

    #[test]
    fn memory_sits_between_rules_and_repo_map_and_mode_guidance_follows_tools() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/r.md"), "RULE-TEXT").unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        std::fs::write(
            tmp.path().join(".laji/memory.md"),
            "- [2026-09-03] MEMORY-TEXT\n",
        )
        .unwrap();
        let global = tmp.path().join("global-memory.md");
        std::fs::write(&global, "- GLOBAL-TEXT\n").unwrap();
        let sources = ContextSources {
            repo_map: "# Repository map\nsrc/lib.rs".into(),
            snippets: vec![],
            ..Default::default()
        };
        let tool = |name: &str| ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        };
        let tools = vec![
            tool("builtin:update_todos"),
            tool("builtin:subagent"),
            tool("builtin:remember"),
        ];
        let opts = PromptOptions {
            approval_mode: ApprovalMode::Plan,
            inline_mode: false,
            subagent_kind: Some("explore".into()),
            global_memory: Some(global),
            skill_preset: None,
            reply_language: ReplyLanguage::En,
            envelope_dynamic_as_first_user: true,
            injection_mode: ContextInjectionMode::Full,
            chat_policy: ChatSurfacePolicy::inactive(),
            companion_surface: false,
            off_repo_prompt_guard: false,
            expert: laji_core::ExpertSelection::Registry,
            expert_skill_filter: laji_expert::ExpertSkillFilter::Inherit,
            media_plane: None,
            system_prompt_composer: None,
            schedule_job_id: None,
            confirm_before_edit: false,
            hints: laji_core::HintDecisions::default(),
            memory_mode: laji_core::MemoryMode::default(),
        };
        let budget = ContextBudget {
            repo_map_chars: 8_000,
            ..ContextBudget::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &budget,
            &sources,
            &opts,
            "",
        );
        let rules = s.find("RULE-TEXT").unwrap();
        let mem = s.find("# Memory (facts").unwrap();
        let proj = s.find("MEMORY-TEXT").unwrap();
        let glob = s.find("GLOBAL-TEXT").unwrap();
        let map = s.find("# Workspace context").unwrap();
        assert!(
            rules < mem && mem < proj && proj < glob && glob < map,
            "{s}"
        );
        assert!(s.contains("# Mode: Plan") && s.contains(PLAN_HEADING));
        assert!(s.contains("read-only exploration sub-agent"));
        assert!(
            s.contains("# Task list") && s.contains("# Delegation") && s.contains("# Remembering")
        );

        // memory_tokens = 0 → 不注入记忆。
        let budget = ContextBudget {
            memory_chars: 0,
            ..ContextBudget::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &budget,
            &sources,
            &PromptOptions::default(),
            "",
        );
        assert!(!s.contains("MEMORY-TEXT"));
    }

    /// 伙伴面：整份词面替换 + 跳过 workspace / rules / 工程上下文。
    ///
    /// 这条测试守的是"独立"二字：一旦有人把 companion 接回 profile 组装（或顺手让规则、repo map
    /// 继续注入），桌宠就会重新长出工程助手的口吻，而这个变化没有任何运行期报错。
    #[test]
    fn companion_surface_swaps_in_companion_prompt_and_skips_workspace_sections() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/r.md"), "RULE-TEXT").unwrap();
        std::fs::write(
            tmp.path().join(".laji/pet-persona.md"),
            "你是小蓝，一只社恐的鲸鱼。",
        )
        .unwrap();
        let sources = ContextSources {
            repo_map: "# Repository map\nsrc/lib.rs".into(),
            ..Default::default()
        };
        let tools = vec![ToolDefinition {
            name: "builtin:read_file".into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        }];
        let opts = PromptOptions {
            companion_surface: true,
            injection_mode: ContextInjectionMode::Full,
            ..Default::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &tools,
            &ContextBudget::default(),
            &sources,
            &opts,
            "",
        );
        assert!(s.contains("# 一个脑子，两种节奏"), "{s}");
        assert!(s.contains("你是小蓝，一只社恐的鲸鱼。"));
        // 词面之外的段一个都不许进来。
        assert!(!s.contains("# Mode:"), "{s}");
        assert!(
            !s.contains("RULE-TEXT"),
            "rules leaked into the companion surface: {s}"
        );
        assert!(!s.contains("# Workspace context"), "repo map leaked: {s}");
    }

    /// 伙伴面的跨会话记忆：会话摘要段必须真的进 system，并换成宠物能用的中文口径。
    ///
    /// 这是她答「昨天我们说了什么」的唯一数据源（语义库要靠 remember 慢慢长，Pet 工作区
    /// 实测一条都没长出来）。之前 `!companion` 把这段整段跳过，用户看到的就是「被尾巴扫没了」。
    #[test]
    fn companion_surface_keeps_cross_session_memory() {
        let tmp = tempfile::tempdir().unwrap();
        let summary = laji_core::WorkspaceSessionSummary {
            session_root_run_id: "old-session".into(),
            workspace_root: tmp.path().display().to_string(),
            latest_run_id: "old-latest".into(),
            title: "你能看看我在干什么吗".into(),
            status: laji_core::RunStatus::Completed,
            files_changed: vec![],
            outcome_excerpt: "看着呢，前台开着一个工作台窗口。".into(),
            turn_count: 2,
            updated_at_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
            conclusion: None,
            coverage_json: None,
            coverage_note: None,
            title_discriminator: None,
        };
        let sources = ContextSources {
            session_summaries: vec![summary],
            exclude_session_root: Some("current-session".into()),
            ..Default::default()
        };
        let opts = PromptOptions {
            companion_surface: true,
            injection_mode: ContextInjectionMode::Full,
            ..Default::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &sources,
            &opts,
            "",
        );
        assert!(s.contains("# 你和他之前聊过的"), "{s}");
        assert!(s.contains("「你能看看我在干什么吗」"), "{s}");
        assert!(s.contains("看着呢，前台开着一个工作台窗口。"), "{s}");
        // 工程面那套坐标不许进宠物词面。
        assert!(!s.contains("session_root"), "{s}");
        assert!(!s.contains("- last: "), "{s}");
    }

    #[test]
    fn memory_file_is_last_resort_fallback() {
        // markdown 是导出视图、不做首选注入源；但召回整段失败（超时/为空）时它必须是
        // 最后一道兼底，否则用户亲眼确认过的事实会整段消失。
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji")).unwrap();
        std::fs::write(
            tmp.path().join(".laji/memory.md"),
            "- [2026-09-03] MEMORY-TEXT\n",
        )
        .unwrap();
        let budget = ContextBudget::default();

        // 召回没有任何产出（`ContextSources::default()`）→ 兼底读文件。
        let fallback = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &budget,
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        assert!(fallback.contains("MEMORY-TEXT"), "{fallback}");

        // 召回有产出 → 只用召回结果，不得再整份注入文件。
        let with_recall = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &budget,
            &ContextSources {
                formatted_memory: Some("# Memory\n\n- injected fact".into()),
                ..Default::default()
            },
            &PromptOptions::default(),
            "",
        );
        assert!(with_recall.contains("injected fact"));
        assert!(
            !with_recall.contains("MEMORY-TEXT"),
            "召回有产出时不得再注入整份文件: {with_recall}"
        );
    }

    #[test]
    fn total_budget_starves_lower_layers_first() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".laji/rules")).unwrap();
        std::fs::write(tmp.path().join(".laji/rules/big.md"), "R".repeat(2500)).unwrap();
        let budget = ContextBudget {
            total_chars: 3200,
            rules_chars: 3000,
            repo_map_chars: 2000,
            snippets_chars: 2000,
            git_status_lines: 0,
            ..ContextBudget::default()
        };
        let sources = ContextSources {
            // 纯 ASCII 样本：L0 规则会把总预算吃光，L1 拿不到任何额度。
            // 注意预算单位已是**字符**（2026-10-05 统一）：中文段不再按字节多花 3 倍，
            // 所以样本量的算法与字节时代不同。
            repo_map: format!("# Repository map\n{}", "m".repeat(2600)),
            snippets: vec![snippet("a.rs", "x")],
            ..Default::default()
        };
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &budget,
            &sources,
            &PromptOptions {
                injection_mode: ContextInjectionMode::Full,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(s.contains(&"R".repeat(2500)), "rules (L0) are kept whole");
        assert!(
            s.contains("repo map omitted") || s.contains("repo map truncated"),
            "L1 被总预算饿死时必须**显式**让位（不得静默丢弃）: {s}"
        );
        assert!(
            !s.contains("10|x"),
            "L3 gets nothing once the total is spent"
        );
    }

    #[test]
    fn selections_are_injected_between_attachments_and_open_files() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        std::fs::write(ws.join("a.rs"), "fn a() {}\n").unwrap();
        std::fs::write(ws.join("b.rs"), "fn b() {}\n").unwrap();
        let hints = ContextHints {
            open_files: vec!["b.rs".into()],
            explicit_paths: vec!["a.rs".into()],
            selections: vec![Selection {
                path: "a.rs".into(),
                start_line: 1,
                end_line: 1,
                text: "fn a() {}".into(),
            }],
            ..ContextHints::default()
        };
        let s = build_system_prompt(
            &ws,
            &hints,
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        let att = s.find("# User-attached files").unwrap();
        let sel = s.find("# Code selected in the editor").unwrap();
        let open = s.find("# Files open in the editor").unwrap();
        assert!(att < sel && sel < open, "{s}");
        assert!(s.contains("## `a.rs` (L1)"));
    }

    #[test]
    fn snippets_respect_count_and_chars() {
        let list = vec![
            snippet("a.rs", "aaa"),
            snippet("b.rs", "bbb"),
            snippet("c.rs", "ccc"),
        ];
        let two = render_snippets(&list, 2, 10_000);
        assert!(two.contains("a.rs") && two.contains("b.rs") && !two.contains("c.rs"));
        let tight = render_snippets(&list, 3, 130);
        assert!(tight.contains("budget exhausted") || tight.contains("omitted"));
        assert_eq!(estimate_tokens("abcdefgh"), 2);
    }

    #[test]
    fn chinese_text_is_not_undercounted() {
        // 旧实现只做 bytes/4：中文 3 字节/字 → 0.75 token/字，而主流 BPE 分词器
        // 实际是 1.0–1.5 token/字。低估 1.3–2 倍 → 中文长会话迟迟撞不到压缩阈值，
        // 最后靠网关 400 兜底。这里钉住「CJK 至少 1 token/字」这个下界。
        let zh = "我们把压缩这条链路从头改了一遍，图片现在会降级而不是被删掉。";
        let n = estimate_tokens(zh);
        let chars = zh.chars().count() as u32;
        assert_eq!(n, chars, "CJK 按 1 token/字：{n} vs {chars}");
        assert!(
            n as usize > zh.len() / 4,
            "新口径必须高于旧的 bytes/4（旧={}，新={n}）",
            zh.len() / 4
        );
    }

    #[test]
    fn mixed_text_weights_ascii_cjk_and_emoji_separately() {
        // 8 ASCII = 2 token；4 汉字 = 4 token；2 emoji = ceil(6/5)=2 token。
        let s = "abcdefgh压缩图片🚀🎯";
        assert_eq!(estimate_tokens(s), 2 + 4 + 2);
        assert_eq!(estimate_tokens(""), 0);
    }

    #[test]
    fn ui_locale_zh_injects_chinese_reply_guidance() {
        let tmp = tempfile::tempdir().unwrap();
        let hints = ContextHints {
            ui_locale: "zh-CN".into(),
            ..ContextHints::default()
        };
        let msgs = build_initial_messages(
            tmp.path(),
            "fix typo",
            &hints,
            &[],
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
        );
        assert!(!msgs[0].content.contains("Simplified Chinese"));
        assert!(is_dynamic_context_message(&msgs[1].content));
        assert!(msgs[1].content.contains("Simplified Chinese"));
    }

    #[test]
    fn ask_and_readonly_modes_inject_guidance() {
        let tmp = tempfile::tempdir().unwrap();
        let ask = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                approval_mode: ApprovalMode::Ask,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(ask.contains("# Mode: Ask (approval required)"));
        assert!(ask.contains("# Communication"));
        assert!(ask.contains("# Final answers"));
        assert!(!ask.contains("While tools are running"));
        assert!(ask.contains("# Output verbosity"));
        assert!(ask.contains("Scratch-pad for this run's own reasoning"));
        assert!(!ask.contains("在 Laji 客户端里注册 serviceone"));

        let code = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions::default(),
            "",
        );
        assert!(code.contains("# Reasoning (internal thought stream)"));
        assert!(code.contains("caller → handler → store"));
        assert!(!ask.contains("Cursor"));
        assert!(!ask.contains("Codex"));

        let ro = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                approval_mode: ApprovalMode::ReadOnly,
                ..PromptOptions::default()
            },
            "",
        );
        assert!(ro.contains("# Mode: Read-only"));
        assert!(!ro.contains("# Mode: Auto"));
    }

    #[test]
    fn chat_surface_uses_thin_role_and_omits_coding_guidance() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("AGENTS.md"), "RULE-TEXT").unwrap();
        let s = build_system_prompt(
            tmp.path(),
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &PromptOptions {
                chat_policy: ChatSurfacePolicy::for_zero_tool_surface(
                    &laji_core::ChatSurfaceSection::default(),
                ),
                ..PromptOptions::default()
            },
            "",
        );
        assert!(s.contains("helpful assistant"));
        assert!(s.contains("Conversational, direct replies"));
        assert!(s.contains("# Final answers"));
        assert!(!s.contains("# User rules"));
        assert!(s.contains("# Product standards"));
        assert!(!s.contains("RULE-TEXT"));
        assert!(s.contains("# Reasoning (internal thought stream)"));
        assert!(!s.contains("# Finding code"));
        assert!(!s.contains("builtin:read_file"));
    }

    /// Manual: `cargo test -p laji-context prompt_matrix_headings -- --ignored --nocapture`
    #[test]
    #[ignore = "dump scenario → injected headings for Cursor vs Laji comparison"]
    fn prompt_matrix_headings() {
        fn headings(system: &str) -> Vec<&'static str> {
            const MARKERS: &[(&str, &str)] = &[
                ("role_code", "# Role"),
                ("role_chat", "helpful assistant"),
                ("communication", "# Communication"),
                ("verbosity", "# Output verbosity"),
                ("reasoning", "# Reasoning (internal thought stream)"),
                ("mode_auto", "# Mode: Auto"),
                ("mode_ask", "# Mode: Ask"),
                ("mode_ro", "# Mode: Read-only"),
                ("mode_debug", "# Mode: Debug"),
                ("mode_plan", "# Mode: Plan"),
                ("out_debug", "# Output guide: debug"),
                ("out_arch", "# Output guide: architecture"),
                ("out_feature", "# Output guide: feature"),
                ("file_io", "Prefer first-class file tools"),
            ];
            MARKERS
                .iter()
                .filter(|(_, m)| system.contains(m))
                .map(|(k, _)| *k)
                .collect()
        }

        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let budget = ContextBudget::default();
        let hints = ContextHints::default();
        let sources = ContextSources::default();
        let tools: Vec<laji_core::ToolDefinition> = Vec::new();

        let scenarios: Vec<(&str, PromptOptions, &str)> = vec![
            (
                "daily_chat",
                PromptOptions {
                    chat_policy: ChatSurfacePolicy::for_zero_tool_surface(
                        &laji_core::ChatSurfaceSection::default(),
                    ),
                    ..PromptOptions::default()
                },
                "Redis 和 Memcached 怎么选？一句话倾向即可。",
            ),
            (
                "explain_readonly",
                PromptOptions {
                    approval_mode: ApprovalMode::ReadOnly,
                    ..PromptOptions::default()
                },
                "为什么 Laji 里 Mermaid 有时显示不全？不要改代码，只解释机制。",
            ),
            (
                "code_auto",
                PromptOptions {
                    approval_mode: ApprovalMode::Auto,
                    ..PromptOptions::default()
                },
                "在 src/foo.rs 把函数 rename 成 bar 并跑测试。",
            ),
            (
                "architecture",
                PromptOptions {
                    approval_mode: ApprovalMode::Auto,
                    ..PromptOptions::default()
                },
                "帮我画一下 MCP 接入的系统架构和关键取舍。",
            ),
            (
                "design_feature",
                PromptOptions {
                    approval_mode: ApprovalMode::Auto,
                    ..PromptOptions::default()
                },
                "写一份登录模块的需求和验收标准。",
            ),
            (
                "debug",
                PromptOptions {
                    approval_mode: ApprovalMode::Debug,
                    ..PromptOptions::default()
                },
                "构建失败 exit 101，帮我定位根因。",
            ),
        ];

        for (name, opts, user) in scenarios {
            let system = build_system_prompt(ws, &hints, &tools, &budget, &sources, &opts, user);
            let h = headings(&system);
            let chars = system.len();
            println!("--- {name} ---");
            println!("user_prompt: {user}");
            println!("system_chars: {chars}");
            println!("headings: {}", h.join(", "));
            println!();
        }
    }

    /// 「Lazy 不预灌」是省流默认值，不是门控：用户显式勾选的技能必须注入，与技能装在哪里无关。
    #[test]
    fn lazy_injection_still_injects_user_selected_skill() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let dir = ws.join(".laji/skills/writing-plans");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: writing-plans\ndescription: Plan before coding\n---\n",
        )
        .unwrap();

        let mut hints = ContextHints::default();
        hints.context_refs.push(ContextRef::Skill {
            name: "writing-plans".into(),
        });
        let opts = PromptOptions {
            injection_mode: ContextInjectionMode::Lazy,
            ..PromptOptions::default()
        };
        let system = build_system_prompt(
            ws,
            &hints,
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &opts,
            "hi",
        );
        assert!(
            system.contains("The following skills are available"),
            "{system}"
        );
        assert!(system.contains("writing-plans"));
    }

    /// 没勾选时，Lazy 仍然不预灌技能目录（省流默认值本身没变）。
    #[test]
    fn lazy_injection_without_selection_keeps_skills_out() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let dir = ws.join(".laji/skills/demo-skill");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: demo-skill\ndescription: A test skill\n---\n",
        )
        .unwrap();

        let opts = PromptOptions {
            injection_mode: ContextInjectionMode::Lazy,
            ..PromptOptions::default()
        };
        let system = build_system_prompt(
            ws,
            &ContextHints::default(),
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &opts,
            "hi",
        );
        // 工作区未勾选的技能在 Lazy 模式下不注入，但客户端内置隐藏技能始终可用。
        assert!(!system.contains("demo-skill"));
        assert!(system.contains("generative-ui"));
        assert!(system.contains("architecture-visual"));
    }

    /// composer 的 `skill:<name>` wire token 必须经归一化变成 skill ref 并注入目录 —— 这是
    /// 「勾选 → 注入」的生产链路；此前 Rust 侧只测过直接塞 `ContextRef::Skill`。
    #[test]
    fn wire_skill_token_reaches_catalog_injection() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let dir = ws.join(".laji/skills/writing-plans");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: writing-plans\ndescription: Plan before coding\n---\n",
        )
        .unwrap();

        let mut hints = ContextHints::default();
        hints.explicit_paths.push("skill:writing-plans".into());
        normalize_explicit_paths(ws, &mut hints);

        let opts = PromptOptions {
            injection_mode: ContextInjectionMode::Lazy,
            ..PromptOptions::default()
        };
        let system = build_system_prompt(
            ws,
            &hints,
            &[],
            &ContextBudget::default(),
            &ContextSources::default(),
            &opts,
            "hi",
        );
        assert!(
            system.contains("The following skills are available"),
            "{system}"
        );
        assert!(system.contains("writing-plans"), "{system}");
    }

    /// 勾选存在、技能层预算为 0：必须留下可追踪的提示，不许静默丢弃勾选。
    #[test]
    fn selected_skill_survives_zero_skill_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let mut hints = ContextHints::default();
        hints.context_refs.push(ContextRef::Skill {
            name: "writing-plans".into(),
        });
        let opts = PromptOptions {
            injection_mode: ContextInjectionMode::Lazy,
            ..PromptOptions::default()
        };
        let budget = ContextBudget {
            rules_chars: 0,
            total_chars: 0,
            ..ContextBudget::default()
        };
        let system = build_system_prompt(
            tmp.path(),
            &hints,
            &[],
            &budget,
            &ContextSources::default(),
            &opts,
            "hi",
        );
        assert!(system.contains("# Available skills"), "{system}");
        assert!(system.contains("writing-plans"), "{system}");
        assert!(
            !system.contains("The following skills are available"),
            "{system}"
        );
    }
}
