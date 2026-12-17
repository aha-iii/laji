//! Plan 模式：计划提取与 Build prompt。
//!
//! 状态机（`ApprovalMode::Plan`）：
//!
//! ```text
//! EXECUTING（只读工具）──模型给出最终文本──► 计划落盘 ──► PlanProposed ──► COMPLETED
//!     客户端点 Build → 新 Run（parent_run_id = 计划 Run）→ 执行
//!     客户端点拒绝        → 不发任何事件，计划卡标 rejected
//! ```
//!
//! 计划 Run 到交付计划就结束：不再 `AwaitingApproval`、不再同 Run 续跑、不发 `PlanResolved`。
//! Build 的新 Run 由客户端发起，user prompt 为 [`continuation_prompt`]（客户端 `plan-build.ts`
//! 持有同构实现）；`RunDeps.plan_continuation_mode` 已 deprecated。

use laji_context::PLAN_HEADING;
use laji_core::{ApprovalMode, RunRecord, TodoItem, TodoStatus};

/// `PlanProposed.call_id`：Plan 审批与工具审批共用 `ApprovalRegistry`，用固定 call_id 区分。
pub const PLAN_CALL_ID: &str = "plan";

/// Plan 澄清 nudge 上限；超出则 fail-closed（Run 报错，不交付正文计划）。
pub const MAX_PLAN_CLARIFY_NUDGES: u8 = 8;

/// Build / Agent 执行期：模型用正文提问但未调 `ask_questions` 时的 nudge 上限。
pub const MAX_EXECUTION_CLARIFY_NUDGES: u8 = 8;

/// Loop 注入：执行期仍有 open todo 时，正文澄清须走 `ask_questions`。
pub const EXECUTION_CLARIFY_NUDGE: &str = "You still have open todos for this run. \
If you need a user decision before continuing, call `builtin:ask_questions` with concrete options — do not ask in plain assistant text. \
Otherwise mark the current todo `in_progress`, keep working, and update the full list with `builtin:update_todos`.";

/// 执行期澄清失败时的用户可见错误前缀。
pub const EXECUTION_CLARIFY_FAIL: &str = "execution_clarify: open todos remain; model must call builtin:ask_questions for user decisions, not plain-text questions.";

/// 执行期仍有未完成 todo、模型未调用工具也未提问就停手时的续跑催促上限（超限后正常收口，不报错）。
pub const MAX_OPEN_TODO_CONTINUE_NUDGES: u8 = 2;

/// Loop 注入：执行期仍有 pending / in_progress todo 时，催模型继续执行或显式更新 todo 状态。
pub const OPEN_TODO_CONTINUE_NUDGE: &str = "You still have pending or in_progress todos for this run. \
Continue executing the remaining steps with tool calls, or call `builtin:update_todos` to mark completed/cancelled items before finishing.";

/// 清单中是否仍有待执行步骤（pending 或 in_progress）。
pub fn todos_have_open_work(todos: &[TodoItem]) -> bool {
    todos
        .iter()
        .any(|t| matches!(t.status, TodoStatus::Pending | TodoStatus::InProgress))
}

/// Loop 注入：模型用正文提问但未写 `## Plan` 时，引导走 `ask_questions` 工具。
pub const PLAN_CLARIFY_NUDGE: &str = "Plan mode: you have not written a `## Plan` section yet. \
If you need user input, call `builtin:ask_questions` with concrete options — do not ask in plain assistant text. \
When requirements are clear (or the user skipped), reply with `## Plan`: `# title`, 1–3 sentence summary, \
detailed `###` plan body, then `- [ ]` todos at the end (one checkbox per action).";

/// Loop 注入：计划正文末尾夹带「请确认后再执行」类段落。
pub const PLAN_EMBEDDED_CONFIRM_NUDGE: &str = "Plan mode: do not embed confirmation questions or \"reply 确认 to proceed\" sections inside `## Plan`. \
Call `builtin:ask_questions` before the plan when input is needed. End `## Plan` with `- [ ]` executable steps only.";

/// Loop 注入：`## Plan` 缺少可解析的执行步骤。
pub const PLAN_MISSING_STEPS_NUDGE: &str = "Plan mode: `## Plan` must end with at least one executable todo (`- [ ] …`, `1.` list, or `一、` sections). \
Use `# title`, a short summary, detailed `###` plan body, then the todo checklist last.";

/// Plan 模式在澄清阶段失败时的用户可见错误前缀。
pub const PLAN_CLARIFY_FAIL: &str =
    "plan_clarify: model must call builtin:ask_questions (or user skips) before writing ## Plan; \
plain-text questions in assistant output are not accepted.";

/// 是否像计划步骤行（编号列表、中文「一、」分节、checkbox 等）。
fn is_plan_step_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return false;
    }
    if t.starts_with("- [ ]") || t.starts_with("- [x]") || t.starts_with("- [X]") {
        return true;
    }
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") {
        return t.len() > 2;
    }
    if let Some(rest) = t.strip_prefix(|c: char| c.is_ascii_digit()) {
        if let Some(body) = rest.strip_prefix('.').or_else(|| rest.strip_prefix(')')) {
            return !body.trim().is_empty();
        }
    }
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if "一二三四五六七八九十".contains(first) {
        return matches!(chars.next(), Some('、' | '.'));
    }
    false
}

fn count_plan_step_lines(text: &str) -> usize {
    text.lines().filter(|l| is_plan_step_line(l)).count()
}

fn strip_checkbox_prefix(line: &str) -> Option<String> {
    let t = line.trim();
    for prefix in ["- [ ]", "- [x]", "- [X]"] {
        if let Some(body) = t.strip_prefix(prefix) {
            let body = body.trim();
            if !body.is_empty() {
                return Some(body.to_string());
            }
        }
    }
    None
}

fn strip_numbered_prefix(line: &str) -> Option<String> {
    let t = line.trim();
    let rest = t.strip_prefix(|c: char| c.is_ascii_digit())?;
    let body = rest.strip_prefix('.').or_else(|| rest.strip_prefix(')'))?;
    let body = body.trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}

fn strip_chinese_prefix(line: &str) -> Option<String> {
    let t = line.trim();
    let mut chars = t.chars();
    let first = chars.next()?;
    if !"一二三四五六七八九十".contains(first) {
        return None;
    }
    match chars.next() {
        Some('、' | '.') => {}
        _ => return None,
    }
    let body = chars.as_str().trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}

/// Parse executable step labels from approved plan markdown (mirrors UI `parsePlanSteps`).
pub fn extract_plan_step_contents(plan_markdown: &str) -> Vec<String> {
    let body = extract_plan(plan_markdown);
    let mut checkbox = Vec::new();
    for line in body.lines() {
        if let Some(text) = strip_checkbox_prefix(line) {
            checkbox.push(text);
        }
    }
    if !checkbox.is_empty() {
        return checkbox;
    }

    let mut numbered = Vec::new();
    for line in body.lines() {
        if let Some(text) = strip_numbered_prefix(line) {
            numbered.push(text);
        }
    }
    if !numbered.is_empty() {
        return numbered;
    }

    let mut chinese = Vec::new();
    for line in body.lines() {
        if let Some(text) = strip_chinese_prefix(line) {
            chinese.push(text);
        }
    }
    chinese
}

/// After Build approval: seed run todos from plan steps (all `pending`; first `update_todos` picks one `in_progress`).
pub fn seed_todos_from_plan_markdown(plan_markdown: &str) -> Vec<TodoItem> {
    extract_plan_step_contents(plan_markdown)
        .into_iter()
        .enumerate()
        .map(|(i, content)| TodoItem {
            id: format!("plan-{i}"),
            content,
            status: TodoStatus::Pending,
        })
        .collect()
}

/// 正文是在向用户追问缺失信息（应走 `ask_questions`），而非交付可执行计划或继续 todo。
pub fn assistant_text_invites_user_clarification(text: &str) -> bool {
    looks_like_clarify_only(text)
}

/// 正文是在向用户追问缺失信息，而非交付可执行计划（Plan 模式应走 `ask_questions`）。
fn looks_like_clarify_only(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() || plan_has_heading(text) {
        return false;
    }
    let steps = count_plan_step_lines(text);
    // 已有多步结构化方案时视为计划正文，不是澄清。
    if steps >= 3 {
        return false;
    }
    if text.contains('?') || text.contains('？') {
        return true;
    }
    const MARKERS: &[&str] = &[
        "请告诉",
        "请告知",
        "请提供",
        "请补充",
        "需要知道",
        "需要您",
        "哪个城市",
        "哪座城市",
        "哪个地区",
        "tell me",
        "which city",
        "please provide",
        "please tell",
    ];
    MARKERS.iter().any(|m| text.contains(m))
}

/// 无 `## Plan` 标题但正文已是结构化步骤时，补标题以便交付 Plan 卡（非代码库任务常见）。
pub fn normalize_plan_for_proposal(assistant_text: &str) -> Option<String> {
    let text = assistant_text.trim();
    if text.is_empty() {
        return None;
    }
    if looks_like_clarify_only(text) {
        return None;
    }
    if plan_has_heading(text) {
        return Some(extract_plan(text));
    }
    let steps = count_plan_step_lines(text);
    if steps >= 2 {
        return Some(format!("{PLAN_HEADING}\n{text}"));
    }
    let has_section_title = text.lines().any(|l| {
        let t = l.trim();
        t.starts_with("# ") || t.starts_with("## ") || (t.starts_with("**") && t.ends_with("**"))
    });
    let has_chinese_section = text.lines().any(is_plan_step_line);
    if steps >= 1 && (has_section_title || has_chinese_section) {
        return Some(format!("{PLAN_HEADING}\n{text}"));
    }
    None
}

/// 是否包含可提交的 `## Plan` 标题（行首、词界正确）。
pub fn plan_has_heading(assistant_text: &str) -> bool {
    let text = assistant_text.trim();
    for (idx, _) in text.match_indices(PLAN_HEADING) {
        let at_line_start = idx == 0 || text.as_bytes()[idx - 1] == b'\n';
        let after = text[idx + PLAN_HEADING.len()..].chars().next();
        let heading_ends = matches!(
            after,
            None | Some('\n') | Some('\r') | Some(' ') | Some(':')
        );
        if at_line_start && heading_ends {
            return true;
        }
    }
    false
}

/// 从模型最终文本中取计划：`## Plan` 标题起到文本末尾（含标题）；没有标题时整段文本即计划。
pub fn extract_plan(assistant_text: &str) -> String {
    let text = assistant_text.trim();
    for (idx, _) in text.match_indices(PLAN_HEADING) {
        let at_line_start = idx == 0 || text.as_bytes()[idx - 1] == b'\n';
        let after = text[idx + PLAN_HEADING.len()..].chars().next();
        let heading_ends = matches!(
            after,
            None | Some('\n') | Some('\r') | Some(' ') | Some(':')
        );
        if at_line_start && heading_ends {
            return text[idx..].trim().to_string();
        }
    }
    text.to_string()
}

/// @deprecated Plan Run 不再续跑：批准后由客户端另起 Build Run。保留供旧 replay 判断。
pub fn plan_executes_after_approve(_plan_run: &RunRecord, parent: Option<&RunRecord>) -> bool {
    let Some(parent) = parent else {
        return false;
    };
    parent.approval_mode != ApprovalMode::Plan
}

/// 计划 markdown 是否夹带「Build 之外还需用户确认」类段落（应走 `ask_questions`）。
pub fn plan_has_embedded_confirmation(plan_markdown: &str) -> bool {
    let body = extract_plan(plan_markdown);
    const MARKERS: &[&str] = &[
        "需要你确认",
        "需要你确认的点",
        "请回复确认",
        "请回复「确认」",
        "请确认后再",
        "请确认后",
        "reply confirm",
        "reply \"confirm\"",
        "before proceeding",
        "before you proceed",
        "needs your confirmation",
    ];
    if MARKERS.iter().any(|m| body.contains(m)) {
        return true;
    }
    body.lines().any(|line| {
        let t = line.trim();
        t.starts_with('#') && (t.contains("确认") || t.contains("confirmation"))
    })
}

/// 提交 Plan 卡前校验；返回需注入的 nudge 文案。
pub fn plan_proposal_nudge(plan_markdown: &str) -> Option<&'static str> {
    let body = extract_plan(plan_markdown);
    if plan_has_embedded_confirmation(&body) {
        return Some(PLAN_EMBEDDED_CONFIRM_NUDGE);
    }
    if count_plan_step_lines(&body) == 0 {
        return Some(PLAN_MISSING_STEPS_NUDGE);
    }
    None
}

/// Build Run 的 user prompt：把批准（或修改）后的计划作为前缀上下文交给执行 Run。
///
/// 计划 Run 自己不再续跑，这段文本现在由客户端（`apps/laji-agent/src/main/plan-build.ts`）
/// 发到新 Run；todo 也不再预置（模型自己建），所以这里不再提 `plan-0` 种子。
pub fn continuation_prompt(plan_markdown: &str, edited: bool) -> String {
    let source = if edited {
        "The user edited and approved the following plan."
    } else {
        "The user approved the following plan."
    };
    format!(
        "{source} Execute it now step by step, verifying as you go; report deviations from the plan explicitly.\n\
         First call `builtin:update_todos` with the full list of steps (ids `plan-0`, `plan-1`, …), mark exactly one step `in_progress`, then update statuses until every step is completed or cancelled.\n\n{}",
        plan_markdown.trim()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_has_heading_detects_valid_section() {
        assert!(!plan_has_heading("请先告诉我出发城市？"));
        assert!(!plan_has_heading("see ## Plan below"));
        assert!(plan_has_heading("## Plan\n1. step"));
        assert!(plan_has_heading("intro\n\n## Plan\n- a"));
    }

    #[test]
    fn extracts_plan_section_or_whole_text() {
        let text = "I looked at the code.\n\n## Plan\n1. edit a.rs\n2. run tests\n";
        assert_eq!(extract_plan(text), "## Plan\n1. edit a.rs\n2. run tests");
        assert_eq!(extract_plan("just do it"), "just do it");
        // 行中出现的 `## Plan` 不算标题。
        assert_eq!(extract_plan("see ## Plan below"), "see ## Plan below");
        assert!(extract_plan("## Plan: steps\n- a").starts_with("## Plan: steps"));
        assert!(extract_plan("## Planning\n- a").starts_with("## Planning"));
    }

    #[test]
    fn plan_executes_only_when_parent_is_not_plan_mode() {
        let native = RunRecord {
            parent_run_id: None,
            approval_mode: ApprovalMode::Plan,
            ..minimal_run_record()
        };
        assert!(!plan_executes_after_approve(&native, None));

        let agent_parent = RunRecord {
            approval_mode: ApprovalMode::Auto,
            ..minimal_run_record()
        };
        let switch_child = RunRecord {
            parent_run_id: Some("agent-1".into()),
            approval_mode: ApprovalMode::Plan,
            ..minimal_run_record()
        };
        assert!(plan_executes_after_approve(
            &switch_child,
            Some(&agent_parent),
        ));
    }

    fn minimal_run_record() -> RunRecord {
        use laji_core::{ModelConfig, RunBudget, RunKind, RunStatus};
        use std::path::PathBuf;

        RunRecord {
            run_id: "r".into(),
            workspace_root: PathBuf::from("/tmp"),
            user_prompt: String::new(),
            mode: 1,
            status: RunStatus::Executing,
            created_at_ms: 0,
            updated_at_ms: 0,
            budget: RunBudget::default(),
            model: ModelConfig::direct("mock", "mock", "http://127.0.0.1"),
            parent_run_id: None,
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Auto,
            kind: RunKind::Root,
            todos: Vec::new(),
            preset: None,
            tool_surface: laji_core::ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
        }
    }

    #[test]
    fn normalize_plan_for_structured_off_repo_body() {
        let travel = "黄山 3 天 2 晚行程方案\n\n一、结论先说\n高铁最快。\n\n二、Day 1\n1. 杭州东出发\n2. 入住汤口\n";
        let normalized = normalize_plan_for_proposal(travel).expect("travel plan");
        assert!(normalized.starts_with("## Plan\n"));
        assert!(normalized.contains("一、结论先说"));
    }

    #[test]
    fn normalize_plan_skips_plain_clarify_text() {
        assert!(normalize_plan_for_proposal("请先告诉我出发城市？").is_none());
    }

    #[test]
    fn normalize_plan_skips_weather_clarify_with_sections() {
        let weather = "要查天气我需要知道你的城市，请告诉我（例如北京、上海浦东）。\n\n\
            一、如果你在中国大陆\n我可以搜索最新预报。\n\n\
            二、如果暂时不确定\n也可以告诉我大概区域。";
        assert!(normalize_plan_for_proposal(weather).is_none());
    }

    #[test]
    fn continuation_prompt_mentions_edit() {
        let p = continuation_prompt("## Plan\n1. x", true);
        assert!(p.starts_with("The user edited and approved"));
        assert!(p.ends_with("## Plan\n1. x"));
        assert!(continuation_prompt("p", false).starts_with("The user approved"));
    }

    #[test]
    fn plan_has_embedded_confirmation_detects_tail_questions() {
        let plan = "## Plan\n1. edit a.rs\n\n## 需要你确认的点\n请回复确认后再执行。";
        assert!(plan_has_embedded_confirmation(plan));
        assert_eq!(plan_proposal_nudge(plan), Some(PLAN_EMBEDDED_CONFIRM_NUDGE));
    }

    #[test]
    fn plan_proposal_nudge_requires_steps() {
        let prose = "## Plan\nOnly background prose without checklist steps.";
        assert_eq!(plan_proposal_nudge(prose), Some(PLAN_MISSING_STEPS_NUDGE));
        let ok = "## Plan\nBackground.\n\n- [ ] edit a.rs\n- [ ] run tests";
        assert_eq!(plan_proposal_nudge(ok), None);
    }

    #[test]
    fn seed_todos_from_plan_markdown_all_pending_with_stable_ids() {
        let plan = "## Plan\n\n- [ ] edit a.rs\n- [ ] run tests";
        let todos = seed_todos_from_plan_markdown(plan);
        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0].id, "plan-0");
        assert_eq!(todos[0].content, "edit a.rs");
        assert_eq!(todos[0].status, TodoStatus::Pending);
        assert_eq!(todos[1].id, "plan-1");
        assert_eq!(todos[1].status, TodoStatus::Pending);
    }
}
