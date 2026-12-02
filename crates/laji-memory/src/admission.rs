//! 记忆写入准入（Memory Admission）：候选内容进入长期记忆前的最后一道门。
//!
//! 与 [`crate::write_gate`] 的分工：
//! - `write_gate` 回答「**来源**有没有资格写」——来源配置、单行约束、长度上限、密钥扫描；
//! - 本模块回答「**内容**够不够格当长期事实」——运行噪声、纯数字、过短、截断半句、过程叙述。
//!
//! 两道门的顺序固定：先 `write_gate` 再 `admission`。准入规则要读内容语义，对一条注定
//! 被拒的空行跑规则纯属浪费。
//!
//! 三条设计约束：
//!
//! 1. **只作用于自动写入**（`UserSaid` / `Inferred` / `SessionDigest`）。用户显式确认的来源
//!    （`UserConfirmed`，覆盖 `builtin:remember` / CLI / settings）永远放行——用户说记就得记，
//!    准入不能替用户否决。
//! 2. **规则可插拔**：一条规则一个名字，拒绝时把名字与原因写进 `memory-ops.jsonl`，
//!    让「为什么没记住这条」可查。
//! 3. **规则无状态、纯函数**：可独立单测，互不依赖。
//!
//! 背景见 `docs/design/memory-architecture-review.md` §4（L1）与
//! `docs/superpowers/specs/2026-10-08-laji-memory-write-inject-design.md` §4.2。

use laji_core::{MemorySource, MemoryWriteRequest};

/// 候选内容的形态；决定哪些规则适用。
///
/// 情景摘要行天然很短（标题 + 状态），不能被语义层的最短长度规则误伤；
/// 反过来，语义候选才需要「不足 20 字没有可复用价值」这条约束。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CandidateKind {
    /// 长期事实（语义记忆）。
    Semantic,
    /// 会话摘要行（情景记忆）。
    EpisodicDigest,
}

/// 待准入的一条候选内容。
#[derive(Debug, Clone, Copy)]
pub struct MemoryCandidate<'a> {
    pub content: &'a str,
    pub source: MemorySource,
    pub kind: CandidateKind,
}

impl<'a> MemoryCandidate<'a> {
    /// 语义候选。
    pub fn semantic(content: &'a str, source: MemorySource) -> Self {
        Self {
            content,
            source,
            kind: CandidateKind::Semantic,
        }
    }

    /// 由写入请求构造（语义候选）。
    pub fn from_request(req: &'a MemoryWriteRequest) -> Self {
        Self::semantic(req.content.as_str(), req.source)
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
    /// 稳定标识：会出现在 `memory-ops` 与统计里，改名等于破坏可观测口径。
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

    /// 默认规则集：覆盖 spec §4.2 列出的噪声形态。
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

    /// 只按**内容规则**评估，不给 `UserConfirmed` 开免检。
    ///
    /// 存量清洗专用：`MemoryStore::sync_workspace` 的导入会把机器生成的摘要行标成
    /// `UserConfirmed`（项目记忆文件每轮 import + export 一次），那些行并不是用户确认过的事实，
    /// 清洗时必须能看穿这层标记。新写入路径**不**使用本方法。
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
    pub fn evaluate_request(&self, req: &MemoryWriteRequest) -> Admission {
        self.evaluate(&MemoryCandidate::from_request(req))
    }
}

/// 语义事实的最小长度：低于此值几乎不可能承载可复用信息。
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
        // 噪声口径只用 `laji-core` 那一份（`RUNTIME_NOISE_MARKERS`）：
        // 准入与摘要抽取必须同源，否则会重现「一边拦住、一边又写进去」。
        laji_core::memory::is_runtime_noise(candidate.content)
            .then(|| "命中运行收尾/故障播报文本".to_string())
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
        if candidate.kind != CandidateKind::Semantic {
            return None;
        }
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
        // 截断本身不足以判负：摘要在 200 字处被截是常态，关键是**还剩下不可执行的半句**。
        // 带可执行结论标记的截断文本仍当事实保留（spec §4.2 的两个条件必须同时成立）。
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

    fn semantic(content: &str, source: MemorySource) -> Admission {
        AdmissionPolicy::default().evaluate(&MemoryCandidate::semantic(content, source))
    }

    #[test]
    fn user_confirmed_is_never_rejected() {
        // 用户说记就得记：即使是纯数字或噪声形态，显式确认也放行。
        assert!(semantic("2", MemorySource::UserConfirmed).is_allowed());
        assert!(semantic(
            "(stopped: wall clock budget of 1000s reached)",
            MemorySource::UserConfirmed
        )
        .is_allowed());
    }

    #[test]
    fn rejects_runtime_noise_and_trivial_content() {
        for noise in [
            "(stopped: wall clock budget of 1000s reached)",
            "(stopped: model returned an empty response 3 times)",
            "2",
            "2。",
            "好的",
            "这条内容被截断了，后半句在这里丢掉了…",
            "Let me check the config first",
            "我去查一下这个函数的调用方",
        ] {
            let verdict = semantic(noise, MemorySource::UserSaid);
            assert!(
                !verdict.is_allowed(),
                "应被拒绝但放行了: {noise} -> {verdict:?}"
            );
        }
    }

    #[test]
    fn allows_real_facts_in_both_languages() {
        for fact in [
            "cargo 测试必须在 WSL 里跑，Windows 侧没有工具链",
            "The user prefers answers in Simplified Chinese",
        ] {
            let verdict = semantic(fact, MemorySource::UserSaid);
            assert_eq!(verdict, Admission::Allow, "应放行: {fact}");
        }
    }

    #[test]
    fn episodic_digest_is_not_subject_to_minimum_length() {
        let verdict = AdmissionPolicy::default().evaluate(&MemoryCandidate {
            content: "修复登录态丢失",
            source: MemorySource::SessionDigest,
            kind: CandidateKind::EpisodicDigest,
        });
        assert_eq!(verdict, Admission::Allow);
    }

    #[test]
    fn truncated_text_with_a_conclusion_marker_is_kept() {
        // 摘要在 200 字处被截断是常态；只要还剩可执行结论，就不算噪声。
        let verdict = semantic(
            "结论：8px 间距被算了两次，已修在 ui-styles.css:2296，其余同层规则也对齐了…",
            MemorySource::UserSaid,
        );
        assert_eq!(verdict, Admission::Allow);
    }

    #[test]
    fn reject_note_carries_rule_name() {
        let verdict = semantic("2", MemorySource::UserSaid);
        let note = verdict.reject_note().expect("must be rejected");
        assert!(note.starts_with("pure_numeric"), "unexpected note: {note}");
    }

    #[test]
    fn permissive_policy_keeps_legacy_behaviour() {
        let policy = AdmissionPolicy::permissive();
        assert!(policy.rule_names().is_empty());
        assert!(policy
            .evaluate(&MemoryCandidate::semantic("2", MemorySource::UserSaid))
            .is_allowed());
    }

    #[test]
    fn rules_are_addable() {
        let mut policy = AdmissionPolicy::permissive();
        policy.add_rule(Box::new(TruncatedRule));
        assert_eq!(policy.rule_names(), vec!["truncated"]);
        assert!(!policy
            .evaluate(&MemoryCandidate::semantic(
                "半句话没说完…",
                MemorySource::UserSaid
            ))
            .is_allowed());
    }
}
