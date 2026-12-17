//! Run 工具能力组合：Session（Tier-0）+ Repo（Tier-1）+ MCP（Tier-2）。
//!
//! `ToolSurface` 与 `ApprovalMode` 正交；Session 工具（澄清 / 模式切换）不受 Chat 面或 Lazy 影响。
//! 见 `docs/superpowers/specs/2026-09-16-laji-run-capabilities-design.md`。

use laji_core::{
    ApprovalMode, ChatSurfaceSection, ContextInjectionMode, HintDecisions, ResolvedPreset,
    ToolSurface, ToolsSection,
};
use laji_tools::{
    ToolRegistry, APP_RUNTIME_TOOLS, ASK_QUESTIONS_TOOL, BROWSER_CLICK_TOOL, BROWSER_NAVIGATE_TOOL,
    BROWSER_SNAPSHOT_TOOL, BROWSER_TYPE_TOOL, FIX_LINTS_TOOL, GENERATE_IMAGE_TOOL,
    GENERATE_VIDEO_TOOL, READ_LINTS_TOOL,
    UPDATE_TODOS_TOOL, WEB_FETCH_TOOL, WEB_SEARCH_TOOL,
};

/// Loop 启动 Run 时的工具解析输入（在 intent 路由之后）。
#[derive(Clone)]
pub struct ResolveRunToolsInput {
    pub snapshot: ToolRegistry,
    pub approval_mode: ApprovalMode,
    /// intent 路由后的 effective surface（Plan 模式仍可能为 Chat）。
    pub tool_surface: ToolSurface,
    pub plan_mode: bool,
    pub auto_mode: bool,
    pub inline_mode: bool,
    pub injection_mode: ContextInjectionMode,
    pub preset: Option<ResolvedPreset>,
    pub mcp_servers: Vec<String>,
    pub chat_surface: ChatSurfaceSection,
    pub tools: ToolsSection,
    /// 已裁决的行为提示（todo 等）。由调用方用 [`resolve_hints`] 算**一次**再传入，
    /// 同一值同时给提示词侧，保证工具表与提示词永远一致。
    pub hints: HintDecisions,
    pub can_spawn: bool,
    /// 专家 `tools` 非空时与合成结果求交；`None` = 不额外收窄。
    pub tool_allowlist: Option<Vec<String>>,
    /// 专家显式 `mcp_servers: []` — 剥离全部 MCP 工具。
    pub mcp_disabled: bool,
    /// 桌面无人值守定时任务：不暴露 ask_questions。
    pub unattended_scheduled: bool,
}

/// 解析本 Run 发给模型的完整工具 registry。
pub fn resolve_run_tools(input: ResolveRunToolsInput) -> ToolRegistry {
    let mut base = if input.can_spawn {
        input.snapshot
    } else {
        input.snapshot.without_subagents()
    };
    if let Some(ref p) = input.preset {
        if !p.tool_providers.is_empty() {
            base = base.filter_by_providers(&p.tool_providers);
        }
    }

    let repo_surface = input.tool_surface.resolve();
    let repo = repo_tools_for_surface(
        repo_tools_filtered(
            base.clone(),
            &input.approval_mode,
            input.inline_mode,
            input.preset.as_ref(),
            input.injection_mode,
            &input.mcp_servers,
            repo_surface.is_companion(),
        ),
        repo_surface,
        &input.chat_surface,
    );
    // 联网、浏览器和媒体工具可供 Chat 与 Code 使用，仓库 lint 仅供 Code 使用。
    // 桌宠不吃这一层：它要的是**白名单那一份**，多塞 lint、浏览器进来就又变成
    // 「词面只列了十样，工具表却多出好几样」——模型会自己去猜那些工具能干什么。
    // 白名单里的 `web_search` / `web_fetch` / `generate_image` 本来就在 base 里，求交即得。
    let universal = if repo_surface.is_companion() {
        ToolRegistry::empty()
    } else {
        base.universal_tools_from(&enabled_universal_tools(&input.tools, repo_surface))
    };
    // 工具侧的出口：直接用调用方算好的那份裁决，不重新求值。
    let include_update_todos = input.hints.todos_tool_allowed;
    let mut session = if input.unattended_scheduled {
        base.session_tools_unattended(include_update_todos)
    } else {
        base.session_tools_from(include_update_todos)
    };
    if input.can_spawn {
        session = session.union(&base.subagent_tools_from());
    }
    let mut merged = session.union(&universal).union(&repo);
    if input.mcp_disabled {
        merged = merged.without_mcp_tools();
    }
    // 桌面运行时自省（app_probe / app_eval / app_input）是**排查专用工具面**：只在
    // Debug 模式组装，或由显式 tool_allowlist 点名（例如 `verifier` 专家）。
    //
    // 它们注册在 builtin 表里，因此普通 Ask / Auto 走 `else { base }`、Plan / ReadOnly
    // 走 `base.read_only()`（app_probe 是 ReadOnly）时都会被顺带带上 —— 而宿主调试桥在
    // 这些场景通常根本没启动，暴露出去只会诱导无效调用。故在此统一摘除。
    if !input.approval_mode.is_debug()
        && !allowlist_requests_app_runtime_tools(input.tool_allowlist.as_deref())
    {
        merged = merged.without_app_runtime_tools();
    }
    if let Some(ref allow) = input.tool_allowlist {
        merged = merged.intersect_tool_names(allow);
    }
    // 行为提示的**兜底收口**：`builtin:update_todos` 是 `ToolKind::ReadOnly`，因此
    // Plan / ReadOnly 审批走 `base.read_only()` 时会绕过上面的 session 层过滤再被带上
    // —— 只关 session 那一处等于没关（`hints_off_drops_the_todos_tool` 抓到的正是
    // 这条泄漏）。这里按同一份裁决再做一次剔除，位置在 allowlist 之后，所以专家显式
    // 点名仍然生效。
    if !input.hints.todos_tool_allowed {
        merged = merged.without_tool_names(&[UPDATE_TODOS_TOOL.to_string()]);
    }
    if input.unattended_scheduled {
        merged = merged.without_tool_names(&[ASK_QUESTIONS_TOOL.to_string()]);
    }
    // 桌宠收口：没有模式概念，也不开子代理（宠物本身就是唯一的交互入口，再开一层
    // 后台 agent 只增加等待，而且子 Run 走 Code 面会拿到比宠物白名单更宽的工具）。
    if input.tool_surface.is_companion() {
        merged = merged.without_subagents();
    }
    #[cfg(windows)]
    let merged = crate::desktop_windows::attach(merged);
    merged
}

/// `tool_allowlist` 是否显式点名了桌面运行时自省工具。
///
/// 只有这种情况（例如 `verifier` 专家）才允许在非 Debug 模式下保留
/// [`APP_RUNTIME_TOOLS`]；其余 Run 一律摘除。
fn allowlist_requests_app_runtime_tools(allow: Option<&[String]>) -> bool {
    match allow {
        Some(names) => names
            .iter()
            .any(|n| APP_RUNTIME_TOOLS.contains(&n.as_str())),
        None => false,
    }
}

/// 求值本 Run 的行为提示裁决（todo 等）。
///
/// **调用方只允许调一次**，然后把同一个值塞进 [`ResolveRunToolsInput::hints`] 与
/// `PromptOptions.hints`。抽成自由函数而不是在结构体里各算一遍，是为了让「算了几次」
/// 在代码里一眼可见：两处各自读配置各判各的，正是历史上工具与提示词漂移的根因。
pub fn resolve_hints(cfg: &laji_core::HintsSection, allowlist: Option<&[String]>) -> HintDecisions {
    let pinned = allowlist.is_some_and(|names| names.iter().any(|n| n == UPDATE_TODOS_TOOL));
    HintDecisions::resolve(cfg, pinned)
}

fn enabled_universal_tools(tools: &ToolsSection, surface: ToolSurface) -> Vec<&'static str> {
    let mut names = Vec::new();
    if tools.web.enabled {
        names.push(WEB_SEARCH_TOOL);
        names.push(WEB_FETCH_TOOL);
    }
    if surface == ToolSurface::Code && tools.lints.enabled {
        names.push(READ_LINTS_TOOL);
        if tools.lints.fix_enabled {
            names.push(FIX_LINTS_TOOL);
        }
    }
    if tools.browser.enabled {
        names.push(BROWSER_NAVIGATE_TOOL);
        names.push(BROWSER_SNAPSHOT_TOOL);
        names.push(BROWSER_CLICK_TOOL);
        names.push(BROWSER_TYPE_TOOL);
    }
    if tools.image.enabled {
        names.push(GENERATE_IMAGE_TOOL);
    }
    if tools.video.enabled {
        names.push(GENERATE_VIDEO_TOOL);
    }
    names
}

fn repo_tools_filtered(
    base: ToolRegistry,
    approval_mode: &ApprovalMode,
    inline_mode: bool,
    preset: Option<&ResolvedPreset>,
    injection_mode: ContextInjectionMode,
    mcp_servers: &[String],
    pet: bool,
) -> ToolRegistry {
    let filtered = if inline_mode {
        base.inline_edit()
    } else if let Some(p) = preset {
        base.filter_by_preset(p)
    } else if approval_mode.is_read_only_toolset() {
        base.read_only()
    } else if !pet
        && injection_mode == ContextInjectionMode::Lazy
        && *approval_mode == ApprovalMode::Ask
    {
        // `lazy_ask_surface` 是**代码面**的省流档：它连 `UNIVERSAL_BUILTIN_TOOLS`（联网 / 出图）
        // 和 `remember` 一起砍掉。桌宠最常用的恰恰是这几样，所以它跳过这一档 ——
        // 否则白名单里写着 `web_search`，求交完却是空的（词面说有、工具表没有）。
        base.lazy_ask_surface()
    } else {
        base
    };
    filtered.filter_by_mcp_servers(mcp_servers)
}

fn repo_tools_for_surface(
    repo: ToolRegistry,
    surface: ToolSurface,
    chat_cfg: &ChatSurfaceSection,
) -> ToolRegistry {
    match surface.resolve() {
        ToolSurface::Code | ToolSurface::Unspecified | ToolSurface::Auto => repo,
        // 桌宠：白名单求交。它既不是零工具面（要干活），也不该拿到仓库工具全集
        // （`run_terminal` / 子代理 / 浏览器在桌宠气泡里都是纯噪音）。
        ToolSurface::Companion => companion_tools(repo, chat_cfg),
        // Chat / Creative 与 Code 面同一份 repo 工具（读 / 写 / 终端 / 搜索）——「要不要用」
        // 交给模型，「能不能用」交给审批档（`repo_tools_filtered` 已先按 approval 过滤，
        // Plan / ReadOnly 到这里只剩只读）。意图不再把闲聊轮剥成零工具；省流发生在
        // 索引预检索与上下文层，不在工具表。MCP 仍受 `allow_mcp` 门禁（默认关）。
        ToolSurface::Chat | ToolSurface::Creative => {
            if chat_cfg.allow_mcp {
                repo
            } else {
                repo.without_mcp_tools()
            }
        }
    }
}

/// 桌宠工具面：`COMPANION_TOOL_NAMES` 求交，再追加 MCP。
///
/// 白名单与词面（`laji_system_prompt::companion`）共用一份常量，所以宠物说的话和它手上的
/// 工具不可能对不上；`render_tools` 对 MCP 工具名原样列出（没有中文词条），装上即会在
/// 「你手上有什么」里出现。
///
/// MCP 不看 [`ChatSurfaceSection::allow_mcp`]（那是 Chat 面的省流开关，要求客户端在
/// `CreateRun.mcp_servers` 里点名），也不要求 `mcp_servers` 非空：桌宠客户端不知道宿主
/// 装了哪些插件，交不出这份名单。`repo` 已按本次 Run 的 `mcp_servers` 过滤过
/// （空 = 不过滤），所以 `strip_repo_builtins()` 拿到的正好是「这台机器上已登记的 MCP」。
fn companion_tools(repo: ToolRegistry, chat_cfg: &ChatSurfaceSection) -> ToolRegistry {
    let allow: Vec<String> = laji_core::COMPANION_TOOL_NAMES
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let pet = repo.intersect_tool_names(&allow);
    if chat_cfg.companion_allow_mcp {
        pet.union(&repo.strip_repo_builtins())
    } else {
        pet
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use laji_tools::{
        ToolRegistry, APP_EVAL_TOOL, APP_INPUT_TOOL, APP_PROBE_TOOL, ASK_QUESTIONS_TOOL,
    };

    fn base_input(surface: ToolSurface, plan_mode: bool) -> ResolveRunToolsInput {
        ResolveRunToolsInput {
            snapshot: ToolRegistry::builtin(),
            approval_mode: if plan_mode {
                ApprovalMode::Plan
            } else {
                ApprovalMode::Ask
            },
            tool_surface: surface,
            plan_mode,
            auto_mode: false,
            inline_mode: false,
            injection_mode: ContextInjectionMode::Lazy,
            preset: None,
            mcp_servers: vec![],
            chat_surface: ChatSurfaceSection::default(),
            tools: ToolsSection::default(),
            hints: HintDecisions::default(),
            can_spawn: true,
            tool_allowlist: None,
            mcp_disabled: false,
            unattended_scheduled: false,
        }
    }

    fn names(reg: &ToolRegistry) -> Vec<String> {
        reg.definitions().into_iter().map(|d| d.name).collect()
    }

    fn has(n: &[String], tool: &str) -> bool {
        n.iter().any(|x| x == tool)
    }

    /// Code 面 + 指定注入 / 审批模式；用于覆盖 `repo_tools_filtered` 的各条分支。
    fn code_input(injection: ContextInjectionMode, mode: ApprovalMode) -> ResolveRunToolsInput {
        let mut input = base_input(ToolSurface::Code, false);
        input.approval_mode = mode;
        input.injection_mode = injection;
        input
    }

    /// 桌面运行时自省工具只在 Debug 模式组装；普通 Ask（eager，走 `else { base }` 分支，
    /// 是本次门控要堵的真正泄漏路径）不得看到它们。
    #[test]
    fn app_runtime_tools_only_assembled_in_debug_mode() {
        let n = names(&resolve_run_tools(code_input(
            ContextInjectionMode::Full,
            ApprovalMode::Ask,
        )));
        assert!(has(&n, "builtin:read_file"));
        assert!(!has(&n, APP_PROBE_TOOL));
        assert!(!has(&n, APP_EVAL_TOOL));
        assert!(!has(&n, APP_INPUT_TOOL));

        let n = names(&resolve_run_tools(code_input(
            ContextInjectionMode::Full,
            ApprovalMode::Debug,
        )));
        assert!(has(&n, APP_PROBE_TOOL));
        assert!(has(&n, APP_EVAL_TOOL));
        assert!(has(&n, APP_INPUT_TOOL));
    }

    /// Lazy+Ask 走 `lazy_ask_surface()`，Plan / ReadOnly 走 `read_only()` —— 后者尤其危险，
    /// 因为 `app_probe` 本身是 ReadOnly，不门控就会漏进只读工具面。
    #[test]
    fn app_runtime_tools_hidden_in_lazy_ask_and_read_only_modes() {
        for (injection, mode) in [
            (ContextInjectionMode::Lazy, ApprovalMode::Ask),
            (ContextInjectionMode::Full, ApprovalMode::Plan),
            (ContextInjectionMode::Full, ApprovalMode::ReadOnly),
            (ContextInjectionMode::Full, ApprovalMode::Auto),
        ] {
            let n = names(&resolve_run_tools(code_input(injection, mode)));
            assert!(
                !has(&n, APP_PROBE_TOOL) && !has(&n, APP_EVAL_TOOL) && !has(&n, APP_INPUT_TOOL),
                "app runtime tools leaked into {mode:?} / {injection:?}"
            );
        }
    }

    /// 专家显式点名时必须保留：`verifier` 专家的 `tools` 即此形态。
    /// 这也是 Allowlist 求交与 Debug 门控的优先级约定 —— 点名 > 模式。
    #[test]
    fn expert_allowlist_may_request_app_runtime_tools() {
        let mut input = code_input(ContextInjectionMode::Full, ApprovalMode::Ask);
        input.tool_allowlist = Some(vec![
            "builtin:read_file".into(),
            APP_PROBE_TOOL.into(),
            APP_INPUT_TOOL.into(),
        ]);
        let n = names(&resolve_run_tools(input));
        assert!(has(&n, "builtin:read_file"));
        assert!(has(&n, APP_PROBE_TOOL));
        assert!(has(&n, APP_INPUT_TOOL));
        // 未点名的同族工具仍被求交清掉。
        assert!(!has(&n, APP_EVAL_TOOL));
    }

    /// Chat / Creative 与 Code 面同一份 repo 工具（读 / 写 / 终端）——「要不要用」交给
    /// 模型，「能不能用」交给审批档。意图路由不再把闲聊轮剥成零工具。
    #[test]
    fn chat_surface_includes_full_repo_tools() {
        let reg = resolve_run_tools(base_input(ToolSurface::Chat, false));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == ASK_QUESTIONS_TOOL));
        assert!(n.iter().any(|x| x == WEB_SEARCH_TOOL));
        assert!(n.iter().any(|x| x == WEB_FETCH_TOOL));
        for name in [
            "builtin:read_file",
            "builtin:write_file",
            "builtin:grep",
            "builtin:run_terminal",
        ] {
            assert!(has(&n, name), "Chat must expose {name}");
        }
    }

    /// Plan 档在面裁剪之前过滤：Chat 面 Plan 下只剩只读 repo 工具。
    #[test]
    fn plan_on_chat_surface_is_read_only() {
        let reg = resolve_run_tools(base_input(ToolSurface::Chat, true));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == ASK_QUESTIONS_TOOL));
        assert!(n.iter().any(|x| x == "builtin:read_file"));
        assert!(!n.iter().any(|x| x == "builtin:write_file"));
        assert!(!n.iter().any(|x| x == "builtin:run_terminal"));
    }

    #[test]
    fn plan_on_code_surface_is_read_only_repo() {
        let reg = resolve_run_tools(base_input(ToolSurface::Code, true));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == ASK_QUESTIONS_TOOL));
        assert!(n.iter().any(|x| x == "builtin:read_file"));
        assert!(!n.iter().any(|x| x == "builtin:write_file"));
    }

    #[test]
    fn auto_surface_delivers_repo_tools() {
        // Auto(4) 解析为 Code：显式「智能」不应意外得到零工具面。
        let reg = resolve_run_tools(base_input(ToolSurface::Auto, false));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == "builtin:read_file"));
        assert!(n.iter().any(|x| x == "builtin:grep"));
    }

    /// 伙伴面：只交付 `COMPANION_TOOL_NAMES`，且**不**吃 `lazy_ask_surface` 那一刀。
    ///
    /// `base_input` 用的是 `Lazy + Ask` —— 正是代码面走 `lazy_ask_surface()` 的组合。
    /// 那条分支会连联网、出图、`remember` 一起砍掉；宠物若跟着走，白名单里写着 `web_search`
    /// 求交后却是空的（"词面说有、工具表没有"）。这条测试就是钉住那个交叉点。
    #[test]
    fn companion_surface_delivers_whitelist_and_skips_lazy_ask() {
        let n = names(&resolve_run_tools(base_input(
            ToolSurface::Companion,
            false,
        )));
        assert!(has(&n, "builtin:read_file"));
        assert!(has(&n, "builtin:write_file"));
        assert!(has(&n, WEB_SEARCH_TOOL), "pet must keep web search: {n:?}");
        assert!(has(&n, WEB_FETCH_TOOL));
        assert!(has(&n, GENERATE_IMAGE_TOOL));
        assert!(has(&n, "builtin:remember"));
        // 桌宠自己的桌面手：在 macOS 和 Windows 注册，别处求交后为空是正常的。
        #[cfg(any(windows, target_os = "macos"))]
        assert!(has(&n, "builtin:computer_use"), "pet must keep the builtin hand: {n:?}");
        // 仓库级工具不进宠物手。
        assert!(!has(&n, "builtin:run_terminal"));
        assert!(!has(&n, "builtin:subagent"));
        assert!(!has(&n, "builtin:read_lints"));
        // 桌宠没有模式概念；但要能追问。
        assert!(has(&n, ASK_QUESTIONS_TOOL));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn desktop_driver_survives_lazy_ask_and_respects_read_only_modes() {
        for mode in [ApprovalMode::Ask, ApprovalMode::Auto, ApprovalMode::Plan, ApprovalMode::ReadOnly] {
            let reg = resolve_run_tools(code_input(ContextInjectionMode::Lazy, mode));
            assert_eq!(
                reg.get("builtin:computer_use").is_some(),
                matches!(mode, ApprovalMode::Ask | ApprovalMode::Auto),
                "{mode:?}"
            );
        }
    }

    #[test]
    fn lazy_ask_code_surface_includes_session_tools() {
        let reg = resolve_run_tools(base_input(ToolSurface::Code, false));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == ASK_QUESTIONS_TOOL));
        assert!(n.iter().any(|x| x == "builtin:read_file"));
    }

    #[test]
    fn unattended_scheduled_job_omits_interactive_session_tools() {
        let mut input = base_input(ToolSurface::Code, true);
        input.unattended_scheduled = true;
        let reg = resolve_run_tools(input);
        let n = names(&reg);
        assert!(!n.iter().any(|x| x == ASK_QUESTIONS_TOOL));
        assert!(n.iter().any(|x| x == "builtin:update_todos"));
    }

    #[test]
    fn plan_includes_update_todos_in_session_tier() {
        let reg = resolve_run_tools(base_input(ToolSurface::Code, true));
        let n = names(&reg);
        assert!(n.iter().any(|x| x == "builtin:update_todos"));
    }

    #[test]
    fn expert_tool_allowlist_intersects() {
        let mut input = base_input(ToolSurface::Code, false);
        input.tool_allowlist = Some(vec!["builtin:grep".into(), "builtin:read_file".into()]);
        let n = names(&resolve_run_tools(input));
        assert!(n.contains(&"builtin:grep".to_string()));
        assert!(n.contains(&"builtin:read_file".to_string()));
        assert!(!n.iter().any(|x| x == "builtin:write_file"));
    }

    #[test]
    fn expert_mcp_disabled_strips_mcp_tools() {
        let mut input = base_input(ToolSurface::Code, false);
        input.mcp_disabled = true;
        let n = names(&resolve_run_tools(input));
        assert!(!n.iter().any(|x| x.starts_with("mcp:")));
        assert!(n.iter().any(|x| x == "builtin:read_file"));
    }

    // ---- 行为提示（todo）工具侧的出口；提示词侧见 `laji-system-prompt/tests/todos_section.rs` ----

    fn with_hints(mode: laji_core::HintMode) -> ResolveRunToolsInput {
        let mut input = code_input(ContextInjectionMode::Full, ApprovalMode::Auto);
        input.hints = HintDecisions::resolve(
            &laji_core::HintsSection {
                todos: laji_core::TodosHintSection { mode, min_steps: 3 },
            },
            false,
        );
        input
    }

    /// 走生产路径：先按 allowlist 求裁决，再交给 `resolve_run_tools`。
    fn with_hints_and_allowlist(
        mode: laji_core::HintMode,
        allow: Vec<String>,
    ) -> ResolveRunToolsInput {
        let mut input = code_input(ContextInjectionMode::Full, ApprovalMode::Auto);
        let cfg = laji_core::HintsSection {
            todos: laji_core::TodosHintSection { mode, min_steps: 3 },
        };
        input.hints = resolve_hints(&cfg, Some(&allow));
        input.tool_allowlist = Some(allow);
        input
    }

    /// 默认档（auto）保留工具 —— 只是提示词侧把门槛抬到 3 步。
    #[test]
    fn hints_auto_keeps_the_todos_tool() {
        let n = names(&resolve_run_tools(with_hints(laji_core::HintMode::Auto)));
        assert!(
            has(&n, UPDATE_TODOS_TOOL),
            "auto mode must keep the tool: {n:?}"
        );
    }

    /// `off` 档必须真的把工具从表里摘掉，而不是只关提示词。
    #[test]
    fn hints_off_drops_the_todos_tool() {
        let n = names(&resolve_run_tools(with_hints(laji_core::HintMode::Off)));
        assert!(
            !has(&n, UPDATE_TODOS_TOOL),
            "`[hints.todos] mode = \"off\"` must drop builtin:update_todos, got {n:?}"
        );
    }

    /// 专家 allowlist 显式点名时，配置 `off` 不得静默剥夺该能力。
    ///
    /// 同时校验「裁决」与「工具表」两侧 —— 只断言工具表会把 allowlist 覆盖是否生效
    /// 这件事漏掉。
    #[test]
    fn allowlist_pin_survives_off_mode() {
        let input = with_hints_and_allowlist(
            laji_core::HintMode::Off,
            vec![
                UPDATE_TODOS_TOOL.to_string(),
                "builtin:read_file".to_string(),
            ],
        );
        assert!(
            input.hints.todos_tool_allowed,
            "resolve_hints must upgrade `off` when the allowlist names the tool"
        );
        let n = names(&resolve_run_tools(input));
        assert!(
            has(&n, UPDATE_TODOS_TOOL),
            "an expert that pins builtin:update_todos must keep it even under `off`: {n:?}"
        );
    }

    // ---- 桌宠面的 MCP：插件装好就该在手上，不靠客户端点名 ----

    /// 注册一个假的 MCP 工具（形状与 `replace_namespace` 同名约定：`mcp:<server>:<tool>`）。
    fn mcp_tool(name: &'static str) -> Arc<dyn laji_core::Tool> {
        struct Mcp(&'static str);
        #[async_trait::async_trait]
        impl laji_core::Tool for Mcp {
            fn name(&self) -> &str {
                self.0
            }
            fn definition(&self) -> laji_core::ToolDefinition {
                laji_core::ToolDefinition {
                    name: self.0.to_string(),
                    description: "fake mcp tool".to_string(),
                    parameters_schema: serde_json::json!({"type": "object"}),
                    kind: laji_core::ToolKind::ReadOnly,
                }
            }
            async fn invoke(
                &self,
                _arguments_json: &str,
                _workspace: &std::path::Path,
            ) -> laji_core::AgentResult<laji_core::ToolInvocationResult> {
                Ok(laji_core::ToolInvocationResult {
                    ok: true,
                    output: String::new(),
                    output_bytes: 0,
                })
            }
        }
        Arc::new(Mcp(name))
    }

    fn companion_input(tools: &[&'static str]) -> ResolveRunToolsInput {
        let mut input = base_input(ToolSurface::Companion, false);
        for t in tools {
            input.snapshot.register(mcp_tool(t));
        }
        input
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn windows_default_and_explicit_desktop_obey_effective_registry() {
        for (prompt, builtin, plugin, disabled) in [
            ("打开 Chrome", true, false, false),
            ("使用 computer_use", true, false, true),
            ("使用 pet-hands 操作", false, true, false),
            ("使用 pet-hands 操作", false, false, true),
        ] {
            let mut input = companion_input(&["mcp:pet-hands:look", "mcp:calendar:list"]);
            input.snapshot = crate::desktop_windows::select(input.snapshot, prompt);
            input.mcp_disabled = disabled;
            let tools = resolve_run_tools(input);
            assert_eq!(tools.get("builtin:computer_use").is_some(), builtin);
            assert_eq!(tools.get("mcp:pet-hands:look").is_some(), plugin);
            assert_eq!(tools.get("mcp:calendar:list").is_some(), !disabled);
        }
    }

    /// 现场症状：pet-hands 插件已装、MCP 已连，桌宠却说「连探头的家伙什都没装好」。
    /// 桌宠客户端交不出 `mcp_servers` 名单，所以同伴面必须自己带上已登记的 MCP。
    #[test]
    fn companion_surface_carries_installed_mcp_tools() {
        let n = names(&resolve_run_tools(companion_input(&[
            "mcp:pet-hands:look",
            "mcp:pet-hands:act",
        ])));
        assert!(
            has(&n, "mcp:pet-hands:look") && has(&n, "mcp:pet-hands:act"),
            "installed MCP tools must reach the companion surface without a client-side list: {n:?}"
        );
        assert!(
            has(&n, "builtin:read_file"),
            "builtin 白名单不得被 MCP 分支吃掉: {n:?}"
        );
        assert!(
            !has(&n, "builtin:run_terminal"),
            "companion 白名单外的 builtin 仍然不得混入: {n:?}"
        );
    }

    /// 仍有退出通道：`[context.chat_surface].companion_allow_mcp = false`。
    #[test]
    fn companion_mcp_can_be_switched_off() {
        let mut input = companion_input(&["mcp:pet-hands:look"]);
        input.chat_surface = ChatSurfaceSection {
            companion_allow_mcp: false,
            ..Default::default()
        };
        let n = names(&resolve_run_tools(input));
        assert!(
            !has(&n, "mcp:pet-hands:look"),
            "companion_allow_mcp = false must drop MCP tools: {n:?}"
        );
        assert!(
            has(&n, "builtin:read_file"),
            "关 MCP 不得连带关掉 builtin: {n:?}"
        );
    }

    /// 回归：同伴面默认开，不等于 Chat 面省流开关被一并打开。
    #[test]
    fn chat_surface_still_gated_by_allow_mcp() {
        let mut input = base_input(ToolSurface::Chat, false);
        input.snapshot.register(mcp_tool("mcp:pet-hands:look"));
        let n = names(&resolve_run_tools(input));
        assert!(
            !has(&n, "mcp:pet-hands:look"),
            "Chat 面仍按 allow_mcp 门控，不得跟着同伴面一起开: {n:?}"
        );
    }
}
