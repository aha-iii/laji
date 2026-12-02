//! Static system-prompt section 正文（由 Composer 按 slot 组装）。

mod communication;
mod communication_chat;
mod conclusion;
mod context_policy;
mod corrections;
mod destructive;
mod media_context;
mod modes;
pub mod output;
mod product_standards;
mod reasoning;
mod role;
pub mod tools;
mod verbosity;
mod verbosity_chat;
mod version_control;
mod visualizations;

pub use communication::COMMUNICATION;
pub use communication_chat::COMMUNICATION_CHAT;
pub use conclusion::CONCLUSION;
pub use context_policy::{chat_tools_section, LAZY, OFF_REPO};
pub use corrections::CORRECTIONS;
pub use destructive::DESTRUCTIVE_ACTIONS;
pub use media_context::MEDIA_CONTEXT;
pub use modes::{
    scheduled_job_section, ASK_MODE, AUTO_MODE, DEBUG_MODE, INLINE_MODE, PLAN_CLARIFY, PLAN_MODE,
    READONLY_MODE, SUBAGENT,
};
pub use product_standards::PRODUCT_STANDARDS;
pub use reasoning::REASONING;
pub use role::ROLE_AND_METHOD;
pub use tools::{composer_inference_guidance, tool_inventory, TOOL_INTENT};
pub use verbosity::OUTPUT_VERBOSITY;
pub use verbosity_chat::OUTPUT_VERBOSITY_CHAT;
pub use version_control::VERSION_CONTROL;
pub use visualizations::{VISUALIZATIONS, VISUALIZATIONS_CHAT};

use laji_core::{StaticPromptOptions, SystemPromptInput, ToolDefinition};

use crate::compose_static;

/// 兼容旧测试：等价于单次 `compose_static`（多段已合并为一条）。
pub fn push_static_sections(
    out: &mut Vec<String>,
    tool_defs: &[ToolDefinition],
    opts: &StaticPromptOptions,
    chat: bool,
    user_prompt: &str,
) {
    let mut opts = opts.clone();
    opts.chat_surface_active = chat;
    let text = compose_static(SystemPromptInput {
        tools: tool_defs,
        opts: &opts,
        user_prompt,
        profile_name: None,
    });
    if !text.is_empty() {
        out.push(text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolDefinition;

    #[test]
    fn file_io_section_when_terminal_and_read_tools() {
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
        let mut out = Vec::new();
        push_static_sections(&mut out, &tools, &StaticPromptOptions::default(), false, "");
        let joined = out.join("\n\n");
        assert!(joined.contains("# File I/O"));
        assert!(joined.contains("# Side outputs"));
        assert!(joined.contains("# Output verbosity"));
        assert!(joined.contains("# Execution discipline"));
    }

    #[test]
    fn architecture_prompt_injects_output_guide() {
        let mut out = Vec::new();
        push_static_sections(
            &mut out,
            &[],
            &StaticPromptOptions {
                approval_mode: laji_core::ApprovalMode::Auto,
                ..StaticPromptOptions::default()
            },
            false,
            "帮我梳理 MCP 系统架构",
        );
        let joined = out.join("\n\n");
        assert!(joined.contains("Output guide: architecture"));
    }

    /// Exact-heading match. A substring check is not enough here: `**# Corrections**`
    /// written inside another section's prose would satisfy `contains("# Corrections")`
    /// while the section itself is missing. (This repo has already been bitten twice by
    /// that class of false green.)
    fn has_section(text: &str, heading: &str) -> bool {
        text.lines().any(|l| l.trim_end() == heading)
    }

    fn tool(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: laji_core::ToolKind::ReadOnly,
        }
    }

    fn compose_for(name: &str, tools: &[ToolDefinition]) -> String {
        let cat = crate::profile_catalog::PromptProfileCatalog::builtin().unwrap();
        crate::compose_static_with_catalog(
            &cat,
            SystemPromptInput {
                tools,
                opts: &StaticPromptOptions::default(),
                user_prompt: "hello",
                profile_name: Some(name),
            },
        )
    }

    /// Chat 面必须拿到"本轮确有联网工具"的正面说明 —— 这正是模型自称"没有联网工具"
    /// 那次的根因：Chat 面看不到 `# Available tools`，工具描述又被 slim 抹掉了。
    #[test]
    fn chat_surface_names_its_web_tools() {
        let opts = StaticPromptOptions {
            chat_surface_active: true,
            ..StaticPromptOptions::default()
        };
        let chat = |tools: &[ToolDefinition]| {
            let cat = crate::profile_catalog::PromptProfileCatalog::builtin().unwrap();
            crate::compose_static_with_catalog(
                &cat,
                SystemPromptInput {
                    tools,
                    opts: &opts,
                    user_prompt: "长电科技现在什么价位",
                    profile_name: None,
                },
            )
        };
        let s = chat(&[tool("builtin:web_search"), tool("builtin:web_fetch")]);
        assert!(has_section(&s, "# Web access in this session"));
        assert!(s.contains("`builtin:web_search`"));
        assert!(s.contains("`builtin:web_fetch`"));
        // 没有联网工具时整段必须消失，否则这段话自己就变成假话。
        let bare = chat(&[]);
        assert!(!has_section(&bare, "# Web access in this session"));
    }

    /// The global reply-behaviour sections are deliberately **global**: every profile —
    /// the five modes, both stage profiles, and the zero-tool chat surface — must load
    /// them. This is the regression guard for "reply format and reply behaviour are the
    /// two things that never go missing".
    #[test]
    fn global_format_sections_load_in_every_profile() {
        let cat = crate::profile_catalog::PromptProfileCatalog::builtin().unwrap();
        for name in cat.profile_names() {
            let s = compose_for(name, &[]);
            for heading in [
                "# Final answers",
                "# Reasoning (internal thought stream)",
                "# Corrections",
            ] {
                assert!(
                    has_section(&s, heading),
                    "profile `{name}` does not load `{heading}`"
                );
            }
        }
    }

    /// The safety sections are gated on the **tool set**, not on the profile name. Guarded
    /// in both directions: they must appear wherever the mutating tools do, and must not
    /// appear in a stage that holds no tools — advice about `rm -rf` in a run that cannot
    /// run a command is noise, and it reads as if the tool were available.
    #[test]
    fn safety_sections_follow_the_tool_set() {
        let tools = [
            tool("builtin:read_file"),
            tool("builtin:run_terminal"),
            tool("builtin:apply_patch"),
        ];
        let code = compose_for("code", &tools);
        assert!(
            has_section(&code, "# Destructive actions"),
            "a run holding apply_patch/run_terminal must carry `# Destructive actions`"
        );
        assert!(
            has_section(&code, "# Version control"),
            "a run holding run_terminal must carry `# Version control`"
        );

        // Same code face, no tools: the final-answer stage.
        let bare = compose_for("code_user_final", &[]);
        assert!(!has_section(&bare, "# Destructive actions"));
        assert!(!has_section(&bare, "# Version control"));
        assert!(
            has_section(&bare, "# Corrections"),
            "`# Corrections` is global and outlives the tool set"
        );
    }

    /// A section that loads everywhere may only reference other sections that load
    /// everywhere — otherwise the link dangles in whichever profile lacks the target.
    /// `# Product standards` is the only such neighbour; `# Final answers` is allowed
    /// because the global sections travel together.
    ///
    /// The new safety sections are deliberately absent from this list: they are code-face
    /// and tool-gated, so they are allowed to reference code-face sections — but they
    /// currently keep no cross-references at all, which is what makes their applies()
    /// predicate free to change without a re-audit.
    #[test]
    fn global_format_sections_reference_only_global_peers() {
        const ALLOWED: [&str; 2] = ["# Final answers", "# Product standards"];
        let globals = [
            ("conclusion", CONCLUSION),
            ("reasoning", REASONING),
            ("corrections", CORRECTIONS),
        ];
        for (name, body) in globals {
            let mut rest = body;
            while let Some(i) = rest.find("**# ") {
                // Skip only the `**` so the captured target keeps its leading `# `.
                let tail = &rest[i + 2..];
                let end = tail.find("**").expect("unterminated section reference");
                let target = &tail[..end];
                assert!(
                    ALLOWED.contains(&target),
                    "`{name}` references `{target}`, which is absent from some profile — the link would dangle"
                );
                rest = &tail[end + 2..];
            }
        }
    }
}
