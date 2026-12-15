//! 记忆写入准入（Memory Admission）：候选内容进入长期记忆前的最后一道门。
//!
//! 与 [`crate::evaluate_retain`] 的分工：
//! - `evaluate_retain`（`encode`）回答「**形态**能不能写」——空行、多行、超长、推断来源确认位；
//! - 本模块回答「**内容**够不够格当长期事实」——运行噪声、纯数字、过短、截断半句、过程叙述。
//!
//! 两道门的顺序固定：先 `encode` 再 `admission`（`mens0-service::ingest` 里先过滤再进写入管线）。
//!
//! 与 Laji 侧 `crates/laji-memory/src/admission.rs` **同口径**（规则名、阈值、标记都对齐），
//! 两处必须一起改：两侧的规则抽取器是同一个 `extract` 表的两个实现，抽取放宽后靠这道门兜住噪声。
//!
//! 三条设计约束：
//!
//! 1. **只作用于自动写入**（`UserSaid` / `Inferred` / 其它机器来源）。`UserConfirmed`
//!    永远放行——用户说记就得记，准入不能替用户否决。
//! 2. **规则可插拔**：一条规则一个名字，`rule` 是稳定标识，便于日志聚合与统计。
//! 3. **规则无状态、纯函数**：可独立单测，互不依赖。

use mens0_contract::{MemorySource, RetainSemanticRequest};

/// Run 收尾 / 故障播报的文本形态：它们属于 Loop 的预算与错误通知，不是事实。
///
/// 与 Laji `laji_core::memory::RUNTIME_NOISE_MARKERS` 同一组，两处必须一起改。
pub const RUNTIME_NOISE_MARKERS: &[&str] = &[
    "(stopped:",
    "wall clock budget",
    "budget reached",
    "empty response",
];

/// `text` 是否命中运行噪声形态（大小写不敏感）。
pub fn is_runtime_noise(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    RUNTIME_NOISE_MARKERS
        .iter()
        .any(|marker| lower.contains(marker))
}

/// 语义事实的最小长度（字符）：低于此值几乎不可能承载可复用信息。
///
/// 「记得」这类宽触发词最常见的误伤——「你还记得吗」（5 字）——就靠这条挡掉。
const MIN_SEMANTIC_CHARS: usize = 20;

/// 可执行结论标记：出现任一即认为文本“还剩下可用信息”，即使被截断也保留。
const CONCLUSION_MARKERS: &[&str] = &[
    "根因",
    "已修",
    "结论",
    "约定",
    "原因",
    "root cause",
    "fixed",
    "conclusion",
    "because",
];

/// 过程叙述的起始形态：说明「接下来要做什么」，不是结论。
const PROGRESS_PREFIXES: &[&str] = &[
    "let me ",
    "i'll ",
    "i will ",
    "i should ",
    "i'm going to",
    "下一步",
    "我先去",
    "我去查",
    "我先读",
    "让我先",
];

/// 待准入的一条候选内容。
#[derive(Debug, Clone, Copy)]
pub struct MemoryCandidate<'a> {
    pub content: &'a str,
    pub source: MemorySource,
}

impl<'a> MemoryCandidate<'a> {
    pub fn new(content: &'a str, source: MemorySource) -> Self {
        Self { content, source }
    }

    /// 由写入请求构造。
    pub fn from_request(req: &'a RetainSemanticRequest) -> Self {
        Self::new(req.content.as_str(), req.source)
    }
}

/// 准入裁决。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admission {
    Allow,
    /// 被某条规则拒绝；`rule` 是稳定标识，便于日志聚合与统计。
    Reject {
        rule: &'static str,
        reason: String,
    },
}

impl Admission {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow)
    }

    /// 拒绝原因的单行描述（允许时为 `None`）。
    pub fn reject_note(&self) -> Option<String> {
        match self {
            Self::Allow => None,
            Self::Reject { rule, reason } => Some(format!("{rule}: {reason}")),
        }
    }
}

/// 单条准入规则。新增规则只需实现本 trait 并交给 [`AdmissionPolicy`]。
pub trait AdmissionRule: Send + Sync {
    /// 稳定标识：会出现在统计里，改名等于破坏可观测口径。
    fn name(&self) -> &'static str;
    /// `Some(reason)` = 拒绝。
    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String>;
}

/// 准入规则集；按注册顺序短路求值。
pub struct AdmissionPolicy {
    rules: Vec<Box<dyn AdmissionRule>>,
}

impl Default for AdmissionPolicy {
    fn default() -> Self {
        Self::with_default_rules()
    }
}

impl AdmissionPolicy {
    /// 空策略：不做任何内容判断（测试与显式关闭场景）。
    pub fn permissive() -> Self {
        Self { rules: Vec::new() }
    }

    /// 默认规则集：与 Laji 侧同名同序。
    pub fn with_default_rules() -> Self {
        let mut policy = Self::permissive();
        policy.add_rule(Box::new(NotBlankRule));
        policy.add_rule(Box::new(PureNumericRule));
        policy.add_rule(Box::new(ProcessNoiseRule));
        policy.add_rule(Box::new(TaskProgressRule));
        policy.add_rule(Box::new(TooShortRule));
        policy.add_rule(Box::new(TruncatedRule));
        policy
    }

    pub fn add_rule(&mut self, rule: Box<dyn AdmissionRule>) -> &mut Self {
        self.rules.push(rule);
        self
    }

    /// 已注册规则的标识列表（诊断 / 文档 / 测试用）。
    pub fn rule_names(&self) -> Vec<&'static str> {
        self.rules.iter().map(|r| r.name()).collect()
    }

    /// 评估一条候选。`UserConfirmed` 直接放行，见模块文档约束 1。
    pub fn evaluate(&self, candidate: &MemoryCandidate<'_>) -> Admission {
        if candidate.source == MemorySource::UserConfirmed {
            return Admission::Allow;
        }
        self.evaluate_content_only(candidate)
    }

    /// 只按**内容规则**评估，不给 `UserConfirmed` 开免检（存量清洗用）。
    pub fn evaluate_content_only(&self, candidate: &MemoryCandidate<'_>) -> Admission {
        for rule in &self.rules {
            if let Some(reason) = rule.reject(candidate) {
                return Admission::Reject {
                    rule: rule.name(),
                    reason,
                };
            }
        }
        Admission::Allow
    }

    /// 便捷入口：写入请求 → 裁决。
    pub fn evaluate_request(&self, req: &RetainSemanticRequest) -> Admission {
        self.evaluate(&MemoryCandidate::from_request(req))
    }
}

struct NotBlankRule;

impl AdmissionRule for NotBlankRule {
    fn name(&self) -> &'static str {
        "not_blank"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        candidate
            .content
            .trim()
            .is_empty()
            .then(|| "内容为空".to_string())
    }
}

struct PureNumericRule;

impl AdmissionRule for PureNumericRule {
    fn name(&self) -> &'static str {
        "pure_numeric"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        let has_letter = candidate.content.chars().any(char::is_alphabetic);
        (!has_letter).then(|| "不含字母/汉字（只有数字或标点）".to_string())
    }
}

struct ProcessNoiseRule;

impl AdmissionRule for ProcessNoiseRule {
    fn name(&self) -> &'static str {
        "process_noise"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        is_runtime_noise(candidate.content).then(|| "命中运行收尾/故障播报文本".to_string())
    }
}

struct TaskProgressRule;

impl AdmissionRule for TaskProgressRule {
    fn name(&self) -> &'static str {
        "task_progress"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        let lower = candidate.content.trim_start().to_ascii_lowercase();
        PROGRESS_PREFIXES
            .iter()
            .find(|prefix| lower.starts_with(*prefix))
            .map(|prefix| format!("是过程叙述而非结论：`{prefix}`"))
    }
}

struct TooShortRule;

impl AdmissionRule for TooShortRule {
    fn name(&self) -> &'static str {
        "too_short"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        let chars = candidate.content.trim().chars().count();
        (chars < MIN_SEMANTIC_CHARS).then(|| format!("不足 {MIN_SEMANTIC_CHARS} 字（{chars}）"))
    }
}

struct TruncatedRule;

impl AdmissionRule for TruncatedRule {
    fn name(&self) -> &'static str {
        "truncated"
    }

    fn reject(&self, candidate: &MemoryCandidate<'_>) -> Option<String> {
        let text = candidate.content.trim_end();
        if !(text.ends_with('…') || text.ends_with("...")) {
            return None;
        }
        // 截断本身不足以判负：关键是**还剩下不可执行的半句**。
        // 带可执行结论标记的截断文本仍当事实保留。
        let lower = text.to_ascii_lowercase();
        if CONCLUSION_MARKERS
            .iter()
            .any(|marker| text.contains(marker) || lower.contains(*marker))
        {
            return None;
        }
        Some("以省略号收尾且无可执行结论：抓取到的是半句".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn semantic(content: &str) -> RetainSemanticRequest {
        RetainSemanticRequest {
            workspace_id: "/w".into(),
            content: content.into(),
            source: MemorySource::UserSaid,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        }
    }

    fn policy() -> AdmissionPolicy {
        AdmissionPolicy::default()
    }

    #[test]
    fn rule_names_are_stable() {
        assert_eq!(
            policy().rule_names(),
            vec![
                "not_blank",
                "pure_numeric",
                "process_noise",
                "task_progress",
                "too_short",
                "truncated"
            ]
        );
    }

    #[test]
    fn long_self_disclosure_is_allowed() {
        let verdict = policy().evaluate_request(&semantic(
            "我最近在用 Rust 重写桌宠的记忆层，打算先去掉向量库",
        ));
        assert!(verdict.is_allowed(), "{verdict:?}");
    }

    #[test]
    fn wide_remember_trigger_noise_is_rejected() {
        // 「记得」是宽触发词，问句是最常见的误伤形态（不足 20 字）。
        let verdict = policy().evaluate_request(&semantic("你还记得吗"));
        assert_eq!(
            verdict,
            Admission::Reject {
                rule: "too_short",
                reason: "不足 20 字（5）".into()
            }
        );
    }

    #[test]
    fn pure_numeric_and_stub_noise_are_rejected() {
        assert_eq!(
            policy().evaluate_request(&semantic("2。")),
            Admission::Reject {
                rule: "pure_numeric",
                reason: "不含字母/汉字（只有数字或标点）".into()
            }
        );
        let stub =
            policy().evaluate_request(&semantic("(stopped: wall clock budget reached after 90s)"));
        assert_eq!(
            stub.reject_note().as_deref(),
            Some("process_noise: 命中运行收尾/故障播报文本")
        );
    }

    #[test]
    fn truncated_half_sentence_is_rejected_but_conclusion_is_kept() {
        assert!(policy()
            .evaluate_request(&semantic("我最近在重构记忆层，卡在 embedding 大概是因为…"))
            .reject_note()
            .is_some());
        assert!(policy()
            .evaluate_request(&semantic("我最近在重构记忆层，结论是先去掉向量库再谈召回…"))
            .is_allowed());
    }

    #[test]
    fn user_confirmed_bypasses_content_rules() {
        let mut req = semantic("2。");
        req.source = MemorySource::UserConfirmed;
        assert!(policy().evaluate_request(&req).is_allowed());
    }
}
