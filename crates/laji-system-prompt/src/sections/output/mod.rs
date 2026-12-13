//! Scenario-specific output guides — injected at most one per run (recommended layouts, not hard templates).

mod architecture;
mod debug;
mod feature;
mod quick_qa;

pub use architecture::OUTPUT_ARCHITECTURE;
pub use debug::OUTPUT_DEBUG;
pub use feature::OUTPUT_FEATURE;
pub use quick_qa::OUTPUT_QUICK_QA;

use laji_core::StaticPromptOptions;

use crate::run_shape::{resolve_run_shape, ModeId, SceneId};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputStyleKind {
    Debug,
    Architecture,
    Feature,
    QuickQa,
}

/// At most one output guide; Plan and Chat surfaces skip scenario guides here.
///
/// 模式分支来自 [`resolve_run_shape`]（单点判定），不再各自读 `opts.debug_mode` 等。
pub fn resolve_output_style(
    opts: &StaticPromptOptions,
    user_prompt: &str,
) -> Option<OutputStyleKind> {
    let shape = resolve_run_shape(opts);
    if shape.mode == ModeId::Plan || shape.has(SceneId::Chat) {
        return None;
    }
    if shape.mode == ModeId::Debug {
        return Some(OutputStyleKind::Debug);
    }
    let p = user_prompt.trim();
    if p.is_empty() {
        return None;
    }
    if !shape.has(SceneId::Scheduled) && looks_like_debug(p) {
        return Some(OutputStyleKind::Debug);
    }
    if looks_like_architecture(p) {
        return Some(OutputStyleKind::Architecture);
    }
    if looks_like_feature(p) {
        return Some(OutputStyleKind::Feature);
    }
    if looks_like_quick_qa(p) {
        return Some(OutputStyleKind::QuickQa);
    }
    None
}

pub fn output_block(kind: OutputStyleKind) -> &'static str {
    match kind {
        OutputStyleKind::Debug => OUTPUT_DEBUG,
        OutputStyleKind::Architecture => OUTPUT_ARCHITECTURE,
        OutputStyleKind::Feature => OUTPUT_FEATURE,
        OutputStyleKind::QuickQa => OUTPUT_QUICK_QA,
    }
}

fn looks_like_debug(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    const ZH: &[&str] = &[
        "排查",
        "报错",
        "没反应",
        "不生效",
        "打不开",
        "崩了",
        "崩溃",
        "卡死",
        "修一下",
        "修这个",
    ];
    const EN: &[&str] = &[
        "debug",
        "crash",
        "exception",
        "traceback",
        "stack trace",
        "not working",
        "doesn't work",
        "bug",
    ];
    ZH.iter().any(|k| prompt.contains(k)) || EN.iter().any(|k| lower.contains(k))
}

fn looks_like_quick_qa(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    const ZH: &[&str] = &[
        "怎么回事",
        "为什么",
        "是不是",
        "有没有",
        "会不会",
        "默认",
        "区别",
        "有哪些",
        "在哪",
        "什么意思",
        "怎么用",
        "吗",
        "？",
    ];
    const EN: &[&str] = &[
        "what is",
        "what's",
        "why does",
        "why is",
        "how does",
        "is there",
        "are there",
        "does it",
        "default",
        "?",
    ];
    ZH.iter().any(|k| prompt.contains(k)) || EN.iter().any(|k| lower.contains(k))
}

fn looks_like_architecture(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    const ZH: &[&str] = &[
        "架构",
        "设计方案",
        "方案对比",
        "技术选型",
        "分层",
        "时序",
        "系统 design",
        "tradeoff",
        "权衡",
    ];
    const EN: &[&str] = &[
        "architecture",
        "system design",
        "design doc",
        "compare approach",
        "trade-off",
        "tradeoff",
    ];
    ZH.iter().any(|k| prompt.contains(k)) || EN.iter().any(|k| lower.contains(k))
}

fn looks_like_feature(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    const ZH: &[&str] = &[
        "需求",
        "prd",
        "验收",
        "用户故事",
        "功能范围",
        "产品需求",
        "写需求",
        "需求文档",
    ];
    const EN: &[&str] = &[
        "requirements",
        "acceptance criteria",
        "user story",
        "feature spec",
        "prd",
    ];
    ZH.iter().any(|k| prompt.contains(k)) || EN.iter().any(|k| lower.contains(k))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn base_opts() -> StaticPromptOptions {
        StaticPromptOptions::default()
    }

    #[test]
    fn plan_suppresses_output_style() {
        let mut o = base_opts();
        o.approval_mode = laji_core::ApprovalMode::Plan;
        assert!(resolve_output_style(&o, "系统架构怎么设计").is_none());
    }

    #[test]
    fn debug_wins_over_architecture_keywords() {
        let mut o = base_opts();
        o.approval_mode = laji_core::ApprovalMode::Debug;
        assert_eq!(
            resolve_output_style(&o, "架构有问题排查一下"),
            Some(OutputStyleKind::Debug)
        );
    }

    #[test]
    fn architecture_keyword() {
        assert_eq!(
            resolve_output_style(&base_opts(), "帮我画一下 MCP 的系统架构"),
            Some(OutputStyleKind::Architecture)
        );
    }

    #[test]
    fn feature_keyword() {
        assert_eq!(
            resolve_output_style(&base_opts(), "写一份 serviceone 的需求和验收标准"),
            Some(OutputStyleKind::Feature)
        );
    }

    #[test]
    fn chat_surface_skips() {
        let mut o = base_opts();
        o.chat_surface_active = true;
        assert!(resolve_output_style(&o, "系统架构").is_none());
    }

    /// Every scenario guide must **defer** to the single conclusion-wording rule in
    /// `# Final answers` — none of them may define its own.
    ///
    /// The `match` in the loop is deliberately exhaustive over [`OutputStyleKind`]:
    /// adding a fourth guide breaks compilation here, which forces the new guide to
    /// be covered by this assertion instead of silently drifting.
    #[test]
    fn debug_keyword_in_auto_mode() {
        assert_eq!(
            resolve_output_style(&base_opts(), "归档按钮点了没反应，排查一下"),
            Some(OutputStyleKind::Debug)
        );
    }

    #[test]
    fn quick_qa_keyword() {
        assert_eq!(
            resolve_output_style(&base_opts(), "现在安装后菜单栏和角标都会有吗？"),
            Some(OutputStyleKind::QuickQa)
        );
        assert_eq!(
            resolve_output_style(&base_opts(), "What is the default for minimizeToTray?"),
            Some(OutputStyleKind::QuickQa)
        );
    }

    #[test]
    fn every_scenario_guide_defers_to_communication() {
        let kinds = [
            OutputStyleKind::Debug,
            OutputStyleKind::Architecture,
            OutputStyleKind::Feature,
            OutputStyleKind::QuickQa,
        ];
        for k in kinds {
            match k {
                OutputStyleKind::Debug
                | OutputStyleKind::Architecture
                | OutputStyleKind::Feature
                | OutputStyleKind::QuickQa => {}
            }
            let body = output_block(k);
            assert!(
                body.contains("conclusion") || body.contains("结论"),
                "{k:?} guide no longer mentions the conclusion at all — dropped by accident?"
            );
            assert!(
                body.contains("**# Final answers**"),
                "{k:?} guide talks about a conclusion but does not link to the single source in `# Final answers`"
            );
        }
    }
}
