//! 意图路由编排：显式 tool_surface → 规则 → LLM refine → 合并策略。

use laji_core::config::IntentRoutingSection;
use laji_core::domain::intent::{
    IntentRouteDecision, IntentRouteInput, IntentRouteTier, QueryIntent,
};
use laji_core::domain::tool_surface::ToolSurface;

use super::rules::classify_rules;

/// 解析有效工具面与可解释决策（默认路由器；插件可通过 [`laji_core::ports::intent_router::IntentRouterPort`] 扩展）。
pub fn route_intent(input: &IntentRouteInput<'_>) -> IntentRouteDecision {
    if !input.config.enabled {
        return IntentRouteDecision::passthrough(input.requested_surface);
    }

    let requested = input.requested_surface;
    let requested_resolved = requested.resolve();
    let mut reasons: Vec<&'static str> = Vec::new();
    let mut tier = IntentRouteTier::Unspecified;
    let mut intent = QueryIntent::Unspecified;

    // Plan 只是能力信封（只读、提问、出计划），不改写 intent，不锁定工具面。
    if input.plan_mode {
        reasons.push("plan_mode_envelope_only");
    }

    // --- 最高优先级：伙伴面锁定 ---
    // 桌宠是一个整词面 + 白名单工具面的组合，它既不该被规则判成 Chat（那样工具全没了，
    // 宠物只能说不能做），也不该被判成 Code（工程手册会把宠物改造成代码助手）。
    // 判成什么都会拆掉这个面，所以这里直接返回，连 Plan 包裹也不参与。
    if requested_resolved == ToolSurface::Companion {
        reasons.push("explicit_companion_surface");
        return finish(
            requested,
            ToolSurface::Companion,
            QueryIntent::General,
            IntentRouteTier::Explicit,
            reasons,
            input.config,
        );
    }

    // --- Tier 0：用户显式 Chat / Creative（Composer 选了「聊天」工具面）---
    // Plan 跳过：Workbench 默认 chat / 旧 UI 自动 code 都不是用户对仓库工具的选择。
    if !input.plan_mode
        && input.client_surface_explicit
        && matches!(
            requested_resolved,
            ToolSurface::Chat | ToolSurface::Creative
        )
    {
        reasons.push("explicit_chat_surface");
        return finish(
            requested,
            requested_resolved,
            QueryIntent::General,
            IntentRouteTier::Explicit,
            reasons,
            input.config,
        );
    }

    // --- 用户显式 Code：锁定工程工具面（Plan 不锁，交给规则 / LLM）---
    // `Auto` 是显式委托路由，不算锁定；`Unspecified` 只在非显式（老客户端发 0）时按 Code 处理。
    if !input.plan_mode
        && input.client_surface_explicit
        && !requested.is_explicit_auto()
        && requested_resolved == ToolSurface::Code
    {
        reasons.push("explicit_code_surface");
        return finish(
            requested,
            ToolSurface::Code,
            QueryIntent::CodeTask,
            IntentRouteTier::Explicit,
            reasons,
            input.config,
        );
    }
    // Spawn already chose the child surface (Chat parent → Chat; Code parent → Code).
    // Forcing Code here pulled repo-map bind on off-repo detached children and stalled them.
    if input.subagent_depth > 0 {
        reasons.push("subagent_inherits_requested_surface");
        return finish(
            requested,
            requested_resolved,
            QueryIntent::Unspecified,
            IntentRouteTier::Explicit,
            reasons,
            input.config,
        );
    }

    // 仅图片、无文字 + Auto/未指定面：走 Chat，跳过仓库工具与索引预检索（显式 Code 已在上方锁定）。
    if input.media_only_turn {
        reasons.push("media_only_vision_turn");
        return finish(
            requested,
            ToolSurface::Chat,
            QueryIntent::General,
            IntentRouteTier::Rule,
            reasons,
            input.config,
        );
    }

    if input.has_workspace_context {
        reasons.push("workspace_context_present");
        tier = IntentRouteTier::Explicit;
        intent = QueryIntent::CodeTask;
        return finish(
            requested,
            ToolSurface::Code,
            intent,
            tier,
            reasons,
            input.config,
        );
    }

    // --- Tier 1：规则 ---
    if let Some(rule_intent) = classify_rules(input) {
        intent = rule_intent;
        tier = IntentRouteTier::Rule;
        reasons.push(match rule_intent {
            QueryIntent::General => super::rules::general_rule_reason(input.user_prompt),
            QueryIntent::OffRepo => "rule_general_off_repo",
            QueryIntent::CodeTask => "rule_code_task_keywords",
            _ => "rule_matched",
        });
    }

    // --- Tier 2：LLM refine ---
    let llm_intent = QueryIntent::parse(input.refine_intent);
    if input.refined_by_model && llm_intent != QueryIntent::Unspecified {
        if tier == IntentRouteTier::Rule {
            tier = IntentRouteTier::Merged;
            reasons.push("llm_refine_merged");
        } else {
            tier = IntentRouteTier::Llm;
            reasons.push("llm_refine_intent");
        }
        // LLM 工程类意图覆盖规则 general（例如「1+1 在代码里哪里算了」——refine 应为 find）。
        if llm_intent.prefers_code_surface() {
            intent = llm_intent;
            reasons.push("llm_code_intent_wins");
        } else if llm_intent.prefers_zero_tool_surface() {
            intent = llm_intent;
            reasons.push(match llm_intent {
                QueryIntent::General => "llm_intent_general",
                QueryIntent::OffRepo => "llm_intent_off_repo",
                QueryIntent::Explain => "llm_intent_explain",
                _ => "llm_intent_zero_tool",
            });
        } else if intent == QueryIntent::Unspecified {
            intent = llm_intent;
        }
    }

    if tier == IntentRouteTier::Unspecified {
        if input.plan_mode {
            reasons.push("plan_mode_no_repo_signal_chat");
            return finish(
                requested,
                ToolSurface::Chat,
                intent,
                IntentRouteTier::Unspecified,
                reasons,
                input.config,
            );
        }
        // 无信号 = 分类器没把握。降到零工具 Chat 的代价是「根本干不了活」（apply_patch 等全没），
        // 而留在 Code 只是多带工具 schema —— 所以无信号一律保持 Code，只有明确的
        // general/off-repo/explain 信号（规则或 LLM）才允许 auto_route 降到 Chat。
        reasons.push("no_route_signal_default_code");
        tier = IntentRouteTier::Explicit;
    }

    let effective = resolve_effective_surface(
        requested,
        intent,
        input.config,
        input.plan_mode,
        input.client_surface_explicit,
        &mut reasons,
    );
    finish(requested, effective, intent, tier, reasons, input.config)
}

fn resolve_effective_surface(
    requested: ToolSurface,
    intent: QueryIntent,
    config: &IntentRoutingSection,
    plan_mode: bool,
    client_surface_explicit: bool,
    reasons: &mut Vec<&'static str>,
) -> ToolSurface {
    // Legacy clients often send Code as their default. Only an explicit Code
    // choice locks the surface, and Plan leaves intent routing enabled.
    let can_route_to_chat = matches!(requested, ToolSurface::Unspecified | ToolSurface::Auto)
        || (requested == ToolSurface::Code && (!client_surface_explicit || plan_mode));
    if intent.prefers_zero_tool_surface()
        && config.auto_route_general
        && can_route_to_chat
    {
        reasons.push("auto_route_to_chat_surface");
        return ToolSurface::Chat;
    }
    if plan_mode
        && intent.prefers_code_surface()
        && matches!(requested, ToolSurface::Chat | ToolSurface::Creative)
    {
        reasons.push("plan_mode_code_intent_uses_code_surface");
        return ToolSurface::Code;
    }
    requested.resolve()
}

fn finish(
    requested: ToolSurface,
    effective: ToolSurface,
    intent: QueryIntent,
    tier: IntentRouteTier,
    mut reasons: Vec<&'static str>,
    config: &IntentRoutingSection,
) -> IntentRouteDecision {
    let suppress_repo = effective.is_zero_tool_surface();
    let off_repo_guard = config.prompt_off_repo_guard
        && !suppress_repo
        && intent.prefers_zero_tool_surface()
        && matches!(requested.resolve(), ToolSurface::Code);
    if off_repo_guard {
        reasons.push("off_repo_prompt_guard_on_code_surface");
    }
    IntentRouteDecision {
        requested_surface: requested,
        effective_surface: effective,
        intent,
        tier,
        reasons,
        suppress_repo_tools: suppress_repo,
        off_repo_prompt_guard: off_repo_guard,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::config::IntentRoutingSection;
    use laji_core::IntentRouteInput;

    fn base_input<'a>(prompt: &'a str, config: &'a IntentRoutingSection) -> IntentRouteInput<'a> {
        IntentRouteInput {
            requested_surface: ToolSurface::Code,
            user_prompt: prompt,
            has_workspace_context: false,
            media_only_turn: false,
            refine_intent: "",
            refined_by_model: false,
            plan_mode: false,
            subagent_depth: 0,
            client_surface_explicit: false,
            config,
        }
    }

    /// 恢复旧行为的配置：`auto_route_general = true`（默认已改为 false，意图只作审计）。
    fn cfg_with_auto_route() -> IntentRoutingSection {
        IntentRoutingSection {
            auto_route_general: true,
            ..IntentRoutingSection::default()
        }
    }

    /// 默认配置：general 意图只记审计，不降 Chat 面（写代码中途随口问一句不再拔工具）。
    #[test]
    fn default_config_keeps_general_on_code() {
        let cfg = IntentRoutingSection::default();
        let d = route_intent(&base_input("1+1=?", &cfg));
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::General);
        assert!(!d.suppress_repo_tools);
        assert!(!d
            .reasons
            .iter()
            .any(|r| *r == "auto_route_to_chat_surface"));
    }

    #[test]
    fn routes_arithmetic_to_chat() {
        let cfg = cfg_with_auto_route();
        let d = route_intent(&base_input("1+1=?", &cfg));
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_eq!(d.intent, QueryIntent::General);
        assert!(d.suppress_repo_tools);
        assert!(d.reasons.iter().any(|r| *r == "rule_arithmetic"));
    }

    #[test]
    fn routes_weather_to_chat() {
        let cfg = cfg_with_auto_route();
        let d = route_intent(&base_input("今天的天气怎么样", &cfg));
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_eq!(d.intent, QueryIntent::OffRepo);
    }

    /// 伙伴面锁定：无论说什么，都不许被规则 / LLM refine 改写成 Chat 或 Code。
    ///
    /// 这是"宠物既要闲聊又要干活"的硬前提 —— 判成 Chat 它就没手，判成 Code 它就开始念工程手册。
    #[test]
    fn companion_surface_is_locked_for_every_kind_of_prompt() {
        let cfg = IntentRoutingSection::default();
        for prompt in [
            "1+1=?",
            "今天的天气怎么样",
            "fix login bug in auth module",
            "你好呀",
        ] {
            let mut inp = base_input(prompt, &cfg);
            inp.requested_surface = ToolSurface::Companion;
            let d = route_intent(&inp);
            assert_eq!(
                d.effective_surface,
                ToolSurface::Companion,
                "prompt: {prompt}"
            );
            assert!(
                !d.suppress_repo_tools,
                "pet must keep its whitelist: {prompt}"
            );
            assert!(d.reasons.iter().any(|r| *r == "explicit_companion_surface"));
        }
    }

    #[test]
    fn code_task_stays_on_code() {
        let cfg = IntentRoutingSection::default();
        let d = route_intent(&base_input("fix login bug in auth module", &cfg));
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::CodeTask);
    }

    #[test]
    fn api_task_routes_to_code_when_surface_unspecified() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("帮我写个接口 api/info", &cfg);
        inp.requested_surface = ToolSurface::Unspecified;
        inp.client_surface_explicit = false;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::CodeTask);
    }

    #[test]
    fn explicit_chat_locks_even_for_code_keywords() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("帮我写个接口 api/info", &cfg);
        inp.requested_surface = ToolSurface::Chat;
        inp.client_surface_explicit = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
    }

    #[test]
    fn explicit_code_survives_general_intent_downgrade() {
        // 用户显式选 Code 后，即使 intent 是 general，auto_route_general 也不能剥掉 repo 工具。
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("Redis 和 Memcached 怎么选？不要调用工具。", &cfg);
        inp.requested_surface = ToolSurface::Code;
        inp.client_surface_explicit = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert!(!d.suppress_repo_tools);
        assert!(d.reasons.iter().any(|r| *r == "explicit_code_surface"));
    }

    #[test]
    fn explicit_auto_is_routable_not_a_code_lock() {
        // UI 选「智能」→ Auto(4)：仍可路由到 Chat，但不会被当成未表态。
        let cfg = cfg_with_auto_route();
        let mut inp = base_input("1+1=?", &cfg);
        inp.requested_surface = ToolSurface::Auto;
        inp.client_surface_explicit = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert!(d.suppress_repo_tools);
        assert!(!d.reasons.iter().any(|r| *r == "explicit_code_surface"));
    }

    #[test]
    fn legacy_unspecified_still_resolves_to_code() {
        // 老客户端发 0：保持「默认 Code」的历史行为，但路由仍可决定。
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("fix login bug in auth module", &cfg);
        inp.requested_surface = ToolSurface::Unspecified;
        inp.client_surface_explicit = false;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
    }

    #[test]
    fn plan_mode_does_not_force_code_or_find_for_travel() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("我想去黄山", &cfg);
        inp.requested_surface = ToolSurface::Chat;
        inp.client_surface_explicit = true;
        inp.plan_mode = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_ne!(d.intent, QueryIntent::Find);
        assert!(d.suppress_repo_tools);
        assert!(d.reasons.iter().any(|r| *r == "plan_mode_envelope_only"));
        assert!(!d.reasons.iter().any(|r| *r == "plan_mode_read_only_tools"));
    }

    #[test]
    fn plan_mode_ignores_explicit_code_lock_for_travel() {
        let cfg = cfg_with_auto_route();
        let mut inp = base_input("我想去黄山", &cfg);
        inp.requested_surface = ToolSurface::Code;
        inp.client_surface_explicit = true;
        inp.plan_mode = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_ne!(d.intent, QueryIntent::Find);
        assert!(d.suppress_repo_tools);
    }

    #[test]
    fn plan_mode_routes_code_task_to_code_despite_explicit_chat() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("fix login bug in auth module", &cfg);
        inp.requested_surface = ToolSurface::Chat;
        inp.client_surface_explicit = true;
        inp.plan_mode = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::CodeTask);
        assert!(!d.suppress_repo_tools);
    }

    #[test]
    fn plan_mode_workspace_context_stays_on_code() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("我想去黄山", &cfg);
        inp.plan_mode = true;
        inp.has_workspace_context = true;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::CodeTask);
    }

    #[test]
    fn media_only_routes_to_chat_on_auto() {
        let cfg = IntentRoutingSection::default();
        let inp = IntentRouteInput {
            user_prompt: "",
            media_only_turn: true,
            ..base_input("", &cfg)
        };
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_eq!(d.intent, QueryIntent::General);
        assert!(d.suppress_repo_tools);
        assert!(d.reasons.iter().any(|r| *r == "media_only_vision_turn"));
    }

    #[test]
    fn media_only_explicit_code_still_locked_by_explicit_surface() {
        let cfg = IntentRoutingSection::default();
        let inp = IntentRouteInput {
            user_prompt: "",
            media_only_turn: true,
            requested_surface: ToolSurface::Code,
            client_surface_explicit: true,
            ..base_input("", &cfg)
        };
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert!(d.reasons.iter().any(|r| *r == "explicit_code_surface"));
    }

    #[test]
    fn consult_prompt_on_auto_routes_to_chat() {
        let cfg = cfg_with_auto_route();
        let mut inp = base_input(
            "Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可。不要调用工具。",
            &cfg,
        );
        inp.requested_surface = ToolSurface::Unspecified;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_eq!(d.intent, QueryIntent::General);
        assert!(d.suppress_repo_tools);
        assert!(d
            .reasons
            .iter()
            .any(|r| *r == "rule_consult_compare" || *r == "rule_no_tools_requested"));
    }

    #[test]
    fn llm_explain_without_workspace_stays_chat() {
        let cfg = cfg_with_auto_route();
        let inp = IntentRouteInput {
            refine_intent: "explain",
            refined_by_model: true,
            user_prompt: "为什么 wide 的 Mermaid 在聊天里右侧被裁切？",
            requested_surface: ToolSurface::Unspecified,
            ..base_input("", &cfg)
        };
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert_eq!(d.intent, QueryIntent::Explain);
        assert!(d.suppress_repo_tools);
    }

    #[test]
    fn vague_prompt_keeps_code_when_no_route_signal() {
        let cfg = IntentRoutingSection::default();
        for (surface, explicit) in [(ToolSurface::Unspecified, false), (ToolSurface::Auto, true)] {
            let mut inp = base_input("标题字号不对，间距太大", &cfg);
            inp.requested_surface = surface;
            inp.client_surface_explicit = explicit;
            let d = route_intent(&inp);
            assert_eq!(d.effective_surface, ToolSurface::Code, "{surface:?}");
            assert!(!d.suppress_repo_tools);
            assert!(d
                .reasons
                .iter()
                .any(|r| *r == "no_route_signal_default_code"));
            assert!(!d.reasons.iter().any(|r| *r == "auto_route_to_chat_surface"));
        }
    }

    #[test]
    fn llm_implement_overrides_weak_rule_signal() {
        let cfg = IntentRoutingSection::default();
        let inp = IntentRouteInput {
            refine_intent: "implement",
            refined_by_model: true,
            user_prompt: "please proceed",
            ..base_input("please proceed", &cfg)
        };
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert_eq!(d.intent, QueryIntent::Implement);
    }

    #[test]
    fn chat_subagent_inherits_requested_chat_not_forced_code() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input(
            "查询今天北京的天气（当前天气 + 今日最高/最低温 + 天气状况）",
            &cfg,
        );
        inp.requested_surface = ToolSurface::Chat;
        inp.subagent_depth = 1;
        inp.client_surface_explicit = false;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Chat);
        assert!(d.suppress_repo_tools);
        assert!(d
            .reasons
            .iter()
            .any(|r| *r == "subagent_inherits_requested_surface"));
        assert!(!d
            .reasons
            .iter()
            .any(|r| *r == "subagent_inherits_code_surface"));
    }

    #[test]
    fn code_subagent_inherits_requested_code_surface() {
        let cfg = IntentRoutingSection::default();
        let mut inp = base_input("fix login bug in auth module", &cfg);
        inp.requested_surface = ToolSurface::Code;
        inp.subagent_depth = 1;
        inp.client_surface_explicit = false;
        let d = route_intent(&inp);
        assert_eq!(d.effective_surface, ToolSurface::Code);
        assert!(!d.suppress_repo_tools);
        assert!(d
            .reasons
            .iter()
            .any(|r| *r == "subagent_inherits_requested_surface"));
    }
}
