//! Tier-1 规则意图分类（零 LLM、可预测、可单测）。
//!
//! 仅在 **无显式 workspace 上下文**（@ 文件、选区、打开文件等）时给出强信号；
//! 有上下文时返回 `None`，交给 LLM refine 或显式 Code 面。

use laji_core::config::IntentRoutingSection;
use laji_core::domain::intent::QueryIntent;
use laji_core::domain::tool_surface::ToolSurface;

use laji_core::IntentRouteInput;

/// 实现类 / 读仓库类关键词（与 runtime `tool_nudge` 对齐并扩展）。
const CODE_TASK_NEEDLES: &[&str] = &[
    "写",
    "修",
    "改",
    "实现",
    "添加",
    "导出",
    "功能",
    "接口",
    "bug",
    "fix",
    "implement",
    "add",
    "export",
    "create",
    "refactor",
    "write",
    "patch",
    "开发",
    "编码",
    "grep",
    "搜索",
    "codebase",
    "read_file",
    "apply_patch",
    "controller",
    "service",
    "migration",
    "测试",
    "test",
    "lint",
    "build",
    "cargo",
    "npm",
];

/// 通用/off-repo 口语模式（中英）。
const GENERAL_PATTERNS: &[&str] = &[
    "天气",
    "weather",
    "气温",
    "下雨",
    "翻译",
    "translate",
    "什么意思",
    "是什么",
    "who is",
    "what is",
    "how is the weather",
    "今天怎么样",
    "明天呢",
    "hello",
    "你好",
    "谢谢",
    "thanks",
];

/// 用户明确要求不调用仓库/内置工具。
const NO_TOOLS_PATTERNS: &[&str] = &[
    "不要调用工具",
    "不要工具",
    "别调用工具",
    "不用工具",
    "无需工具",
    "don't use tools",
    "do not use tools",
    "no tools",
];

/// 咨询 / 选型 / 对比（无改仓库信号）。
const CONSULT_PATTERNS: &[&str] = &[
    "怎么选",
    "如何选择",
    "选哪个",
    "哪个好",
    "区别",
    "对比",
    "选型",
    " compare ",
    "comparison",
    "which one",
    "difference between",
    " vs ",
    " versus ",
];

const FILE_SUFFIXES: &[&str] = &[
    ".tsx", ".ts", ".jsx", ".js", ".rs", ".go", ".java", ".py", ".md", ".json", ".yaml", ".yml",
    ".toml", ".css", ".html", ".vue", ".sql",
];

/// General 规则命中时的可审计原因码。
pub fn general_rule_reason(prompt: &str) -> &'static str {
    let prompt = prompt.trim();
    if is_pure_arithmetic(prompt) {
        "rule_arithmetic"
    } else if looks_no_tools_requested(prompt) {
        "rule_no_tools_requested"
    } else if looks_consult_or_compare(prompt) {
        "rule_consult_compare"
    } else {
        "rule_general"
    }
}

/// 规则层分类；`None` 表示无足够信号。
pub fn classify_rules(input: &IntentRouteInput<'_>) -> Option<QueryIntent> {
    if !input.config.rule_routing_enabled {
        return None;
    }
    if input.has_workspace_context {
        return None;
    }
    let prompt = input.user_prompt.trim();
    if prompt.is_empty() {
        return None;
    }
    if input.config.rule_arithmetic && is_pure_arithmetic(prompt) {
        return Some(QueryIntent::General);
    }
    if looks_no_tools_requested(prompt) {
        return Some(QueryIntent::General);
    }
    if looks_consult_or_compare(prompt) {
        return Some(QueryIntent::General);
    }
    if contains_file_path_or_suffix(prompt) {
        return Some(QueryIntent::CodeTask);
    }
    if has_code_task_keywords(prompt) {
        return Some(QueryIntent::CodeTask);
    }
    if input.config.rule_general_off_repo && looks_general_off_repo(prompt) {
        return Some(QueryIntent::OffRepo);
    }
    None
}

/// 纯算术表达式：`1+1=?`、`(3 * 4) / 2` 等。
pub fn is_pure_arithmetic(prompt: &str) -> bool {
    let s = prompt
        .trim()
        .trim_end_matches(|c: char| {
            c == '?' || c == '？' || c == '.' || c == '。' || c == '=' || c == '＝'
        })
        .trim();
    if s.is_empty() || s.chars().count() > 64 {
        return false;
    }
    let mut allowed = 0usize;
    for c in s.chars() {
        if c.is_ascii_digit()
            || matches!(c, '+' | '-' | '*' | '/' | '%' | '(' | ')' | '.' | ' ' | '=')
            || c == '＋'
            || c == '－'
            || c == '×'
            || c == '÷'
            || c == '＝'
        {
            allowed += 1;
        } else {
            return false;
        }
    }
    allowed > 0 && s.chars().any(|c| c.is_ascii_digit())
}

fn looks_no_tools_requested(prompt: &str) -> bool {
    let lower = prompt.to_lowercase();
    NO_TOOLS_PATTERNS.iter().any(|p| lower.contains(p))
}

fn looks_consult_or_compare(prompt: &str) -> bool {
    let lower = format!(" {} ", prompt.to_lowercase());
    CONSULT_PATTERNS.iter().any(|p| lower.contains(p))
}

fn has_code_task_keywords(prompt: &str) -> bool {
    let lower = prompt.to_lowercase();
    CODE_TASK_NEEDLES.iter().any(|n| lower.contains(n))
}

fn contains_file_path_or_suffix(prompt: &str) -> bool {
    for token in prompt.split_whitespace() {
        let t = token.trim_matches(|c: char| {
            matches!(
                c,
                '`' | '\'' | '"' | '(' | ')' | '（' | '）' | '，' | '。' | '；' | ';' | ','
            )
        });
        if t.contains('/') && FILE_SUFFIXES.iter().any(|s| t.ends_with(s)) {
            return true;
        }
        if FILE_SUFFIXES.iter().any(|s| t.ends_with(s)) {
            return true;
        }
    }
    false
}

fn looks_general_off_repo(prompt: &str) -> bool {
    let lower = prompt.to_lowercase();
    if GENERAL_PATTERNS.iter().any(|p| lower.contains(p)) {
        return true;
    }
    // 极短且无代码信号的句子（如「1+1=?」已在 arithmetic 分支处理）。
    let char_count = prompt.chars().count();
    if char_count <= 48 && !has_code_task_keywords(prompt) && !prompt.contains('/') {
        // 「帮我」「请问」+ 非工程词
        let cleaned = lower
            .replace("请问", "")
            .replace("帮我", "")
            .replace("please", "")
            .trim()
            .to_string();
        if cleaned.chars().count() <= 32 && !has_code_task_keywords(&cleaned) {
            // 含问号或等于号的短句倾向 general（已排除算术）
            if prompt.contains('?') || prompt.contains('？') || prompt.contains('=') {
                return false; // arithmetic 已处理；= 可能是别的
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(prompt: &'a str, config: &'a IntentRoutingSection) -> IntentRouteInput<'a> {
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

    #[test]
    fn arithmetic_is_general() {
        assert!(is_pure_arithmetic("1+1=?"));
        assert!(is_pure_arithmetic("  (10 - 3) * 2  "));
        assert!(!is_pure_arithmetic("fix 1+1 test"));
        let cfg = IntentRoutingSection::default();
        assert_eq!(
            classify_rules(&input("1+1=?", &cfg)),
            Some(QueryIntent::General)
        );
    }

    #[test]
    fn weather_is_off_repo() {
        let cfg = IntentRoutingSection::default();
        assert_eq!(
            classify_rules(&input("今天的天气怎么样", &cfg)),
            Some(QueryIntent::OffRepo)
        );
    }

    #[test]
    fn api_task_is_code() {
        let cfg = IntentRoutingSection::default();
        assert_eq!(
            classify_rules(&input("帮我写个 API，测试 app/connect2", &cfg)),
            Some(QueryIntent::CodeTask)
        );
    }

    #[test]
    fn redis_pick_routes_general_not_code() {
        let cfg = IntentRoutingSection::default();
        let p = "Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可。不要调用工具。";
        assert_eq!(classify_rules(&input(p, &cfg)), Some(QueryIntent::General));
    }

    #[test]
    fn no_tools_phrase_is_general() {
        let cfg = IntentRoutingSection::default();
        assert_eq!(
            classify_rules(&input("解释一下 MCP，不要调用工具", &cfg)),
            Some(QueryIntent::General)
        );
    }

    #[test]
    fn workspace_context_skips_rules() {
        let cfg = IntentRoutingSection::default();
        let inp = IntentRouteInput {
            has_workspace_context: true,
            ..input("1+1=?", &cfg)
        };
        assert_eq!(classify_rules(&inp), None);
    }
}
