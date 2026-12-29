//! Mode 槽护栏 + catalog 加载期校验的测试。
//!
//! 这组测试把三条"约定"变成"编译产物"：
//! 1. **每种可达 RunShape 的 Mode 槽恰好一段手册**（Chat 面为 0）——防止将来新增
//!    `ApprovalMode` 时静默产出"没有模式手册"的 run（历史缺陷：`code_default` 裸奔）。
//! 2. **`ModeId` 与 `ApprovalMode` 一一对应**，不存在兜底伪模式 —— 这是"模式只有一份
//!    表示"的编译期/测试期执行器（历史缺陷 A#14：`Fallback` 自称的权限与 policy 相反）。
//! 3. **catalog 引用的 contributor / slot / route 必须自洽**，且每种模式都有路由 ——
//!    加载期 fail-fast，而不是运行期静默丢段。

use std::collections::HashSet;

use laji_core::{
    ApprovalMode, ContextInjectionMode, SectionSlot, StaticPromptOptions, SystemPromptInput,
    ToolDefinition, ToolKind,
};
use laji_system_prompt::profile_catalog::PromptProfileCatalog;
use laji_system_prompt::registry::PromptSectionRegistry;
use laji_system_prompt::run_shape::{resolve_run_shape, ModeId, SceneId};
use laji_system_prompt::ProfileCatalogError;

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
        tool("builtin:run_terminal", ToolKind::Execute),
        tool("builtin:apply_patch", ToolKind::Write),
        tool("builtin:update_todos", ToolKind::Write),
        tool("builtin:ask_questions", ToolKind::ReadOnly),
        tool("builtin:subagent", ToolKind::ReadOnly),
    ]
}

fn opts_for_mode(mode: ModeId) -> StaticPromptOptions {
    StaticPromptOptions {
        approval_mode: mode.to_approval_mode(),
        injection_mode: ContextInjectionMode::Full,
        ..StaticPromptOptions::default()
    }
}

/// 渲染 Mode 槽的全部片段（与 Composer 内部同一条过滤规则）。
fn mode_fragments(opts: &StaticPromptOptions, tools: &[ToolDefinition]) -> Vec<String> {
    let registry = PromptSectionRegistry::with_builtins();
    let catalog = PromptProfileCatalog::builtin().unwrap();
    let profile = catalog.resolve_profile_name(opts).to_string();
    mode_fragments_for_profile(opts, tools, &profile, &catalog, &registry)
}

fn mode_fragments_for_profile(
    opts: &StaticPromptOptions,
    tools: &[ToolDefinition],
    profile: &str,
    catalog: &PromptProfileCatalog,
    registry: &PromptSectionRegistry,
) -> Vec<String> {
    let input = SystemPromptInput {
        tools,
        opts,
        user_prompt: "task",
        profile_name: Some(profile),
    };
    registry.render_slot(SectionSlot::Mode, &input, catalog, profile)
}

fn count_mode_manuals(frags: &[String]) -> usize {
    frags
        .iter()
        .filter(|f| f.trim_start().starts_with("# Mode:"))
        .count()
}

#[test]
fn lazy_auto_keeps_the_same_prefix_across_tasks() {
    use laji_core::SystemPromptComposerPort;
    let composer = laji_system_prompt::Composer::new();
    let tools = tools();
    let mut opts = opts_for_mode(ModeId::Auto);
    opts.injection_mode = ContextInjectionMode::Lazy;
    opts.confirm_before_edit = true;
    let stable = |user_prompt| {
        composer
            .compose_envelope(SystemPromptInput {
                tools: &tools,
                opts: &opts,
                user_prompt,
                profile_name: None,
            })
            .0
    };
    let prompt = stable("Fix a bug in the attached file");
    assert_eq!(prompt, stable("Explain the repository architecture"));
    assert!(prompt.contains("Page or Cite coverage"));
}

/// `ModeId` 与 `ApprovalMode` 必须是**双射**：既没有两个模式塌成一个，
/// 也没有哪个 `ApprovalMode` 找不到对应（这曾是 `Fallback` 出现的原因）。
#[test]
fn mode_id_bijects_with_approval_mode() {
    let all = [
        ApprovalMode::Ask,
        ApprovalMode::Auto,
        ApprovalMode::ReadOnly,
        ApprovalMode::Plan,
        ApprovalMode::Debug,
    ];
    let mut seen: HashSet<ModeId> = HashSet::new();
    for m in all {
        let id = ModeId::from_approval_mode(m);
        assert!(
            seen.insert(id),
            "two ApprovalMode variants collapse into {id:?}"
        );
        assert_eq!(id.to_approval_mode(), m, "{id:?} does not roundtrip");
    }
    assert_eq!(
        seen.len(),
        ModeId::ALL.len(),
        "ModeId::ALL is out of sync with ApprovalMode"
    );
}

#[test]
fn every_mode_has_exactly_one_mode_manual() {
    let tools = tools();
    for mode in ModeId::ALL {
        let opts = opts_for_mode(mode);
        let frags = mode_fragments(&opts, &tools);
        assert_eq!(
            count_mode_manuals(&frags),
            1,
            "mode {:?} must have exactly 1 `# Mode:` manual, got fragments: {:#?}",
            mode,
            frags
        );
    }
}

/// 穷举 `ModeId × 2^4 场景 = 80` 组合：Mode 槽手册数必须 = 1（Chat 面 = 0）。
///
/// Chat 面是唯一允许为 0 的形态（设计上显式关闭 Mode 段）。
/// 注意场景**永远不会**把手册数变成 0 或 2 —— 场景正交，不参与模式判定。
#[test]
fn mode_manual_is_exactly_one_for_every_reachable_run_shape() {
    let tools = tools();
    for mode in ModeId::ALL {
        for mask in 0u8..16 {
            let mut opts = opts_for_mode(mode);
            if mask & 1 != 0 {
                opts.inline_mode = true;
            }
            if mask & 2 != 0 {
                opts.subagent_kind = Some("explore".into());
            }
            if mask & 4 != 0 {
                opts.schedule_job_id = Some("job-nightly".into());
            }
            if mask & 8 != 0 {
                opts.chat_surface_active = true;
            }

            let shape = resolve_run_shape(&opts);
            let frags = mode_fragments(&opts, &tools);
            let expected = if shape.has(SceneId::Chat) { 0 } else { 1 };

            assert_eq!(
                count_mode_manuals(&frags),
                expected,
                "shape {:?} expected {} `# Mode:` manual(s); fragments: {:#?}",
                shape,
                expected,
                frags
            );
        }
    }
}

/// 回归护栏（替代旧的 `fallback_mode_is_not_bare`）：
/// 「Plan + 无人值守」过去会让五个布尔全 false、在 prompt 端裸奔。
/// 现在 runtime 端统一降级为 `Auto`，因此无论该 Run 怎么组合开关，
/// Mode 槽都必然恰好一段 —— 且那一段就是 `Auto` 的手册。
#[test]
fn plan_plus_unattended_run_is_never_bare() {
    let tools = tools();
    // runtime 的 `reduce_approval_mode(Plan, unattended=true)` 结果：
    let opts = StaticPromptOptions {
        approval_mode: ApprovalMode::Auto,
        schedule_job_id: Some("job-nightly".into()),
        injection_mode: ContextInjectionMode::Full,
        ..StaticPromptOptions::default()
    };
    assert_eq!(resolve_run_shape(&opts).mode, ModeId::Auto);
    let frags = mode_fragments(&opts, &tools);
    assert_eq!(count_mode_manuals(&frags), 1, "fragments: {:#?}", frags);
    assert!(
        frags.iter().any(|f| f.contains("# Mode: Auto")),
        "a scheduled Plan run must degrade to the Auto manual; fragments: {:#?}",
        frags
    );
}

/// 回归护栏：无人值守定时任务必须真的注入 scheduled 段（历史缺陷：白名单缺失导致死配置）。
#[test]
fn scheduled_scene_injects_its_section() {
    let tools = tools();
    for mode in ModeId::ALL {
        let mut opts = opts_for_mode(mode);
        opts.schedule_job_id = Some("job-1".into());
        let frags = mode_fragments(&opts, &tools);
        if resolve_run_shape(&opts).has(SceneId::Chat) {
            continue;
        }
        assert!(
            frags.iter().any(|f| f.contains("Scheduled automation job")),
            "mode {:?} + scheduled must inject the scheduled section; fragments: {:#?}",
            mode,
            frags
        );
    }
}

/// 回归护栏：**阶段 profile 不得吞掉 Mode 手册**。
///
/// `prompt_phase_split` 打开后，Code 面的首个 system prompt 走 `code_tool_loop`。
/// 该 profile 曾继承 `code_auto`（Mode 白名单里只有 `mode_auto`），于是 Plan / ReadOnly
/// 的 Run 一进工具环就再也看不到自己的 `# Mode:` 手册 —— 模型看到的是一个"没有模式约束"
/// 的自己。现在阶段只砍用户可见格式段，Mode 手册与真实模式保持一致。
#[test]
fn phase_profiles_keep_the_real_mode_manual() {
    let tools = tools();
    let registry = PromptSectionRegistry::with_builtins();
    let catalog = PromptProfileCatalog::builtin().unwrap();
    for profile in ["code_tool_loop", "code", "code_auto"] {
        for mode in ModeId::ALL {
            let opts = opts_for_mode(mode);
            let frags = mode_fragments_for_profile(&opts, &tools, profile, &catalog, &registry);
            assert_eq!(
                count_mode_manuals(&frags),
                1,
                "profile `{profile}` must still declare the real mode for {mode:?}; fragments: {:#?}",
                frags
            );
        }
    }
}

/// 回归护栏：**任何面的 profile 都不得吞掉 `# Visualizations`**。
///
/// 工具环（`code_tool_loop`）是 Code 面每一轮都走的阶段；而终稿 profile 的判据是
/// "本轮 tools 为空"（runtime 的 `prompt_phase_split` 分支），模型不调终结工具、直接
/// 出文本时该条件永远不成立 —— 所以工具环就是**事实上的终稿阶段**。曾经把
/// `builtin:visualizations` 放进它的 `contributors_remove`，导致"何时该画图"这条规则的
/// 实际命中率跌到 **0.2%**（181 会话 / 5301 次请求实测仅 9 次）。
///
/// 加载期另有 V10 兜底（`profile_catalog::validate`）；这条测试是它的显式化身，
/// 防止有人"顺手"把 V10 也一起优化掉。
#[test]
fn surface_profiles_keep_visualizations() {
    let tools = tools();
    let registry = PromptSectionRegistry::with_builtins();
    let catalog = PromptProfileCatalog::builtin().unwrap();
    let cases = [
        ("code", false),
        ("code_tool_loop", false),
        ("code_user_final", false),
        ("chat_zero_tool", true),
    ];
    for (profile, chat) in cases {
        let opts = StaticPromptOptions {
            approval_mode: ApprovalMode::Auto,
            injection_mode: ContextInjectionMode::Full,
            chat_surface_active: chat,
            ..StaticPromptOptions::default()
        };
        let input = SystemPromptInput {
            tools: &tools,
            opts: &opts,
            user_prompt: "task",
            profile_name: Some(profile),
        };
        let frags = registry.render_slot(SectionSlot::Verbosity, &input, &catalog, profile);
        let joined = frags.join("\n");
        assert!(
            joined.contains("# Visualizations"),
            "profile `{profile}` lost the `# Visualizations` section; fragments: {frags:#?}"
        );
    }
}

#[test]
fn builtin_catalog_validates() {
    let registry = PromptSectionRegistry::with_builtins();
    PromptProfileCatalog::builtin()
        .unwrap()
        .validate(&registry)
        .expect("builtin catalog must be self-consistent");
}

#[test]
fn validate_rejects_unregistered_contributor() {
    let cat = PromptProfileCatalog::parse(
        r#"
[routes]
ask = "p"
auto = "p"
readonly = "p"
plan = "p"
debug = "p"
chat_surface = "p"
[profiles.p]
slots = ["role"]
contributors = ["builtin:does_not_exist"]
"#,
    )
    .unwrap();
    let err = cat
        .validate(&PromptSectionRegistry::with_builtins())
        .unwrap_err();
    assert!(
        matches!(err, ProfileCatalogError::UnknownContributor { .. }),
        "got {err:?}"
    );
}

#[test]
fn validate_rejects_contributor_whose_slot_is_not_allowed() {
    let cat = PromptProfileCatalog::parse(
        r#"
[routes]
ask = "p"
auto = "p"
readonly = "p"
plan = "p"
debug = "p"
chat_surface = "p"
[profiles.p]
slots = ["role"]
contributors = ["builtin:mode_auto"]
"#,
    )
    .unwrap();
    let err = cat
        .validate(&PromptSectionRegistry::with_builtins())
        .unwrap_err();
    assert!(
        matches!(err, ProfileCatalogError::ContributorSlotNotAllowed { .. }),
        "got {err:?}"
    );
}

#[test]
fn validate_rejects_route_to_unknown_profile() {
    let cat = PromptProfileCatalog::parse(
        r#"
[routes]
ask = "p"
auto = "nope"
readonly = "p"
plan = "p"
debug = "p"
chat_surface = "p"
[profiles.p]
slots = ["role"]
contributors = ["builtin:role_code"]
"#,
    )
    .unwrap();
    let err = cat
        .validate(&PromptSectionRegistry::with_builtins())
        .unwrap_err();
    assert!(
        matches!(err, ProfileCatalogError::RouteToUnknownProfile { .. }),
        "got {err:?}"
    );
}

/// **V8**：少配一种模式的路由 = 启动失败。
///
/// 这是"没有兜底 profile"这条设计的执行器 —— 兜底会把漏配从启动失败
/// 降级成静默走在错误的 profile 上。
#[test]
fn validate_rejects_missing_mode_route() {
    let cat = PromptProfileCatalog::parse(
        r#"
[routes]
ask = "p"
auto = "p"
readonly = "p"
plan = "p"
chat_surface = "p"
[profiles.p]
slots = ["role"]
contributors = ["builtin:role_code"]
"#,
    )
    .unwrap();
    let err = cat
        .validate(&PromptSectionRegistry::with_builtins())
        .unwrap_err();
    match err {
        ProfileCatalogError::MissingRoute { route } => assert_eq!(route, "debug"),
        other => panic!("expected MissingRoute{{route:\"debug\"}}, got {other:?}"),
    }
}
