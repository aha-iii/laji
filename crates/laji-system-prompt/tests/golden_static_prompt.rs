//! Golden snapshots of the static system prompt — the "zero behavior change" proof
//! used while collapsing mode resolution into a single point (`run_shape`).
//!
//! Regenerate baselines (only when a change is *intentionally* visible):
//! ```text
//! UPDATE_GOLDEN=1 cargo test -p laji-system-prompt --test golden_static_prompt
//! ```
//! A plain run compares byte-for-byte against `tests/golden/<case>.md`.

use std::path::PathBuf;

use laji_core::{
    ApprovalMode, ContextInjectionMode, StaticPromptOptions, SystemPromptInput, ToolDefinition,
    ToolKind,
};
use laji_system_prompt::compose_static;

fn tool(name: &str, kind: ToolKind) -> ToolDefinition {
    ToolDefinition {
        name: name.into(),
        description: String::new(),
        parameters_schema: serde_json::json!({}),
        kind,
    }
}

/// Fixed tool set. Deliberately **excludes** `builtin:write_file` so the `mcp_config`
/// contributor never touches this machine's `config_dir()` — snapshots must be deterministic.
fn tools() -> Vec<ToolDefinition> {
    vec![
        tool("builtin:read_file", ToolKind::ReadOnly),
        tool("builtin:grep", ToolKind::ReadOnly),
        tool("builtin:read_tool_artifact", ToolKind::ReadOnly),
        tool("builtin:run_terminal", ToolKind::Execute),
        tool("builtin:apply_patch", ToolKind::Write),
        tool("builtin:update_todos", ToolKind::Write),
        tool("builtin:ask_questions", ToolKind::ReadOnly),
        tool("builtin:subagent", ToolKind::ReadOnly),
        tool("builtin:remember", ToolKind::Write),
    ]
}

struct Case {
    name: &'static str,
    opts: StaticPromptOptions,
    profile: Option<&'static str>,
    prompt: &'static str,
    /// `None` = 用默认工具集；`Some` = 该用例专属工具集（例如 Chat 面那套无仓库工具的集合）。
    tools: Option<Vec<ToolDefinition>>,
}

fn base() -> StaticPromptOptions {
    StaticPromptOptions {
        injection_mode: ContextInjectionMode::Full,
        ..StaticPromptOptions::default()
    }
}

fn cases() -> Vec<Case> {
    let mut out = Vec::new();
    let mut push = |name, f: &dyn Fn(&mut StaticPromptOptions), profile, prompt| {
        let mut opts = base();
        f(&mut opts);
        out.push(Case {
            name,
            opts,
            profile,
            prompt,
            tools: None,
        });
    };

    // 「无模式」已不可达：模式恒等于 `approval_mode`，没有任何组合能让它落空。
    // `plain` 记录的是 `StaticPromptOptions::default()`（即 `ApprovalMode::default()`）
    // 这一条基线，取代了过去的 `fallback` 用例。
    push("plain", &|_| {}, None, "hi");
    push(
        "chat",
        &|o| o.chat_surface_active = true,
        None,
        "Redis 怎么选",
    );
    push(
        "plan",
        &|o| o.approval_mode = ApprovalMode::Plan,
        None,
        "帮我加一个联系详情接口",
    );
    push(
        "readonly",
        &|o| o.approval_mode = ApprovalMode::ReadOnly,
        None,
        "explain the mermaid render path",
    );
    push(
        "ask",
        &|o| o.approval_mode = ApprovalMode::Ask,
        None,
        "把登录超时改成 30s",
    );
    push(
        "debug",
        &|o| o.approval_mode = ApprovalMode::Debug,
        None,
        "桌面控制台选不中文本",
    );
    push(
        "auto",
        &|o| o.approval_mode = ApprovalMode::Auto,
        None,
        "重构这个模块",
    );
    push(
        "inline_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.inline_mode = true;
        },
        None,
        "改成 async",
    );
    push(
        "subagent_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.subagent_kind = Some("explore".into());
        },
        None,
        "找出所有调用点",
    );
    push(
        "scheduled_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.schedule_job_id = Some("job-nightly-1".into());
        },
        None,
        "汇总昨日构建失败",
    );
    // 过去 `ApprovalMode::Plan` + 无人值守会被投影成"五个布尔全 false"，
    // 在 prompt 端表现为无 Mode 段的 `fallback`。现在 runtime 端已把该 Run 显式
    // 降级为 `Auto`，所以这组开关在 prompt 层的等价基线就是 `scheduled_auto`。
    push(
        "scheduled_plan_reduced_to_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.schedule_job_id = Some("job-nightly-2".into());
        },
        None,
        "巡检一遍待办",
    );
    push(
        "offrepo_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.off_repo_prompt_guard = true;
        },
        None,
        "解释一下 CAP 定理",
    );
    push(
        "composer_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.composer_inference = true;
        },
        None,
        "帮我设计一个限流方案",
    );
    push(
        "confirm_auto",
        &|o| {
            o.approval_mode = ApprovalMode::Auto;
            o.confirm_before_edit = true;
        },
        None,
        "重构这个模块",
    );
    push(
        "architecture_auto",
        &|o| o.approval_mode = ApprovalMode::Auto,
        None,
        "帮我梳理 MCP 系统架构",
    );
    // Feature guide 此前**零 golden 覆盖**（17 份基线里没有一条 prompt 命中 需求/PRD/验收），
    // 导致改 `sections/output/feature.rs` 不会有任何快照报警。补上这一格。
    push(
        "feature_auto",
        &|o| o.approval_mode = ApprovalMode::Auto,
        None,
        "写一份需求文档和验收标准",
    );
    push(
        "tool_loop",
        &|o| o.approval_mode = ApprovalMode::Auto,
        Some("code_tool_loop"),
        "调查一下",
    );
    push(
        "user_final",
        &|o| o.approval_mode = ApprovalMode::Auto,
        Some("code_user_final"),
        "总结",
    );

    // Chat 面 + 真实工具集（无仓库工具、有联网/浏览器/出图），锁住
    // `# Web access in this session`（`builtin:chat_tools`）—— 模型自称"我没有联网工具"
    // 的那次故障就发生在这个组合下，而 `chat` 用例的工具集里没有联网工具，该段按设计
    // 不渲染，覆盖不到。
    out.push({
        let mut opts = base();
        opts.chat_surface_active = true;
        Case {
            name: "chat_web",
            opts,
            profile: None,
            prompt: "长电科技现在什么价位，给个 DCF 估值区间",
            tools: Some(vec![
                tool("builtin:web_search", ToolKind::ReadOnly),
                tool("builtin:web_fetch", ToolKind::ReadOnly),
                tool("builtin:browser_navigate", ToolKind::ReadOnly),
                tool("builtin:generate_image", ToolKind::Write),
                tool("builtin:ask_questions", ToolKind::ReadOnly),
            ]),
        }
    });

    out
}

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden")
}

fn first_diff(expected: &str, actual: &str) -> String {
    let e: Vec<&str> = expected.lines().collect();
    let a: Vec<&str> = actual.lines().collect();
    for i in 0..e.len().max(a.len()) {
        let (el, al) = (
            e.get(i).copied().unwrap_or("<EOF>"),
            a.get(i).copied().unwrap_or("<EOF>"),
        );
        if el != al {
            return format!(
                "first difference at line {}:\n  golden: {el}\n  actual: {al}\n( golden {} lines / actual {} lines )",
                i + 1,
                e.len(),
                a.len()
            );
        }
    }
    "unknown difference".to_string()
}

#[test]
fn golden_static_prompt_unchanged() {
    let update = std::env::var("UPDATE_GOLDEN").is_ok();
    std::fs::create_dir_all(golden_dir()).unwrap();
    let default_tools = tools();
    let mut failures: Vec<String> = Vec::new();

    for c in cases() {
        let case_tools = c.tools.as_deref().unwrap_or(&default_tools);
        let text = compose_static(SystemPromptInput {
            tools: case_tools,
            opts: &c.opts,
            user_prompt: c.prompt,
            profile_name: c.profile,
        });
        let path = golden_dir().join(format!("{}.md", c.name));
        if update {
            std::fs::write(&path, &text).unwrap();
            continue;
        }
        match std::fs::read_to_string(&path) {
            Ok(expected) if expected == text => {}
            Ok(expected) => failures.push(format!(
                "[{}]\n{}",
                c.name,
                first_diff(&expected, &text)
            )),
            Err(e) => failures.push(format!(
                "[{}] missing golden {}: {e}\n  (run: UPDATE_GOLDEN=1 cargo test -p laji-system-prompt --test golden_static_prompt)",
                c.name,
                path.display()
            )),
        }
    }

    assert!(
        failures.is_empty(),
        "golden static prompt mismatch ({} case(s)):\n\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}
