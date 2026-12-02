//! 归纳作业的纯逻辑：材料归一、prompt 构造、模型输出解析与三路分流。
//!
//! 设计依据 `docs/design/memory-usability-arch.md` §2。本模块**无 IO、不调模型、不碰数据库**：
//! 模型调用、水位推进与持久化由 `laji-runtime` 的归纳作业负责，这里只提供可独立单测的判定。
//!
//! 四条边界：
//! - 内容准入只走既有 [`crate::admission`]，本模块不另造去噪规则；
//! - 近重复判定只走既有 [`crate::tokenize`]（CJK bigram），不另造分词；
//! - 幂等键只由「规范化内容 + 命名空间」决定，**不含时间戳/随机值**，重跑必须命中同一行；
//! - 任何车道都不产出 pinned 写入（[`WriteIntent::pinned`] 恒为 `false`）。

use std::collections::HashSet;

use laji_core::MemorySource;
use serde::{Deserialize, Serialize};

use crate::admission::MemoryCandidate;
use crate::admission::{Admission, AdmissionPolicy, CandidateKind as AdmissionCandidateKind};
use crate::tokenize::tokenize;

/// 归纳阈值。默认值即文档 §2 的口径；运行时从配置覆盖后再传入，本模块不读配置。
#[derive(Debug, Clone, PartialEq)]
pub struct InductionThresholds {
    /// `induction_min_sessions`：终态会话数低于此值直接早退，不调模型。
    pub min_sessions: usize,
    /// `induction_max_input_chars`：材料总字符上限。
    pub max_input_chars: usize,
    /// 用户 `remember` 事实的条数上限。
    pub max_facts: usize,
    /// `induction_max_candidates`：单次作业接受的候选条数上限。
    pub max_candidates: usize,
    /// `induction_min_evidence_sessions`：自动升格要求的最小证据会话数。
    pub min_evidence_sessions: usize,
    /// `auto_promote_min_confidence`：自动升格的最低置信度。
    pub auto_promote_min_confidence: f64,
    /// `tentative_floor`：进入 tentative 车道的最低置信度。
    pub tentative_floor: f64,
}

impl Default for InductionThresholds {
    fn default() -> Self {
        Self {
            min_sessions: 3,
            max_input_chars: 12_000,
            max_facts: 200,
            max_candidates: 20,
            min_evidence_sessions: 3,
            auto_promote_min_confidence: 0.85,
            tentative_floor: 0.60,
        }
    }
}

/// 全局命名空间：`scope = global` 的条目落在这里（文档 §2.3）。
pub const GLOBAL_NAMESPACE: &str = "__global__";

/// 自动升格条目的权重：**非 pinned**，可被后续观测覆盖或撤销。
pub const AUTO_PROMOTE_WEIGHT: f64 = 0.75;

/// tentative 车道权重：与 `MemorySource::Inferred` 的既有权重保持一致。
pub const TENTATIVE_WEIGHT: f64 = 0.5;

/// 一条已终结会话的摘要输入。只取摘要行与终态字段，**不喂会话正文**。
#[derive(Debug, Clone)]
pub struct SessionSummaryInput {
    pub session_id: String,
    /// `workspace_session_summaries` 的摘要行（标题 + 状态）。
    pub digest_line: String,
    pub status: Option<String>,
    pub files: Vec<String>,
    pub conclusion: Option<String>,
}

/// 用户 `remember` 的事实（mens0 中 `UserSaid` / `UserConfirmed` 的条目原文行）。
#[derive(Debug, Clone)]
pub struct RememberedFactInput {
    pub entry_id: String,
    pub content: String,
    pub user_confirmed: bool,
}

/// 归一后的归纳材料。只有材料充足时才会产出，因此「拿到材料」即「可以调模型」。
#[derive(Debug, Clone)]
pub struct InductionMaterial {
    pub workspace_id: String,
    /// 每行一条，已去空白、去重、剔除运行噪声。
    pub lines: Vec<String>,
    /// 参与材料构建的终态会话数。
    pub session_count: usize,
    /// 参与材料构建的用户事实条数。
    pub fact_count: usize,
    /// 材料总字符数（截断后）。
    pub char_count: usize,
    /// 是否因 `max_input_chars` 被截断（供审计记录）。
    pub truncated: bool,
    /// 被准入规则拦下的材料行数（`(stopped: …)` 等）。
    pub dropped_noise: usize,
}

/// 材料构建结果。不足时**早退**：调用方拿不到 [`InductionMaterial`]，也就构造不出 prompt。
#[derive(Debug, Clone)]
pub enum MaterialOutcome {
    Ready(InductionMaterial),
    Insufficient { sessions: usize, required: usize },
}

impl MaterialOutcome {
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready(_))
    }

    pub fn material(&self) -> Option<&InductionMaterial> {
        match self {
            Self::Ready(material) => Some(material),
            Self::Insufficient { .. } => None,
        }
    }

    pub fn into_material(self) -> Option<InductionMaterial> {
        match self {
            Self::Ready(material) => Some(material),
            Self::Insufficient { .. } => None,
        }
    }
}

/// 构造归纳材料。终态会话数 < `min_sessions` 时**早退**（文档 §2.1），连材料都不产出。
pub fn build_material(
    workspace_id: &str,
    sessions: &[SessionSummaryInput],
    facts: &[RememberedFactInput],
    limits: &InductionThresholds,
) -> MaterialOutcome {
    let usable: Vec<&SessionSummaryInput> = sessions
        .iter()
        .filter(|s| !s.session_id.trim().is_empty())
        .collect();
    if usable.len() < limits.min_sessions {
        return MaterialOutcome::Insufficient {
            sessions: usable.len(),
            required: limits.min_sessions,
        };
    }

    let policy = AdmissionPolicy::default();
    let mut lines: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut dropped_noise = 0usize;
    let mut fact_count = 0usize;

    for session in &usable {
        let mut line = format!(
            "[session:{}] {}",
            session.session_id.trim(),
            session.digest_line.trim()
        );
        if let Some(status) = non_empty(session.status.as_deref()) {
            line.push_str(&format!(" | status: {status}"));
        }
        if !session.files.is_empty() {
            line.push_str(&format!(" | files: {}", session.files.join(", ")));
        }
        if let Some(conclusion) = non_empty(session.conclusion.as_deref()) {
            line.push_str(&format!(" | conclusion: {conclusion}"));
        }
        admittable_line(
            &policy,
            &line,
            AdmissionCandidateKind::EpisodicDigest,
            MemorySource::SessionDigest,
            &mut seen,
            &mut lines,
            &mut dropped_noise,
        );
    }

    for fact in facts.iter().take(limits.max_facts) {
        let line = format!("[fact] {}", fact.content.trim());
        let source = if fact.user_confirmed {
            MemorySource::UserConfirmed
        } else {
            MemorySource::UserSaid
        };
        if admittable_line(
            &policy,
            &line,
            AdmissionCandidateKind::Semantic,
            source,
            &mut seen,
            &mut lines,
            &mut dropped_noise,
        ) {
            fact_count += 1;
        }
    }

    let mut material_lines: Vec<String> = Vec::new();
    let mut char_count = 0usize;
    let mut truncated = false;
    for line in lines {
        let width = line.chars().count();
        if char_count + width <= limits.max_input_chars {
            char_count += width;
            material_lines.push(line);
            continue;
        }
        let budget = limits.max_input_chars.saturating_sub(char_count);
        if budget > 0 {
            let (head, _) = truncate_chars(&line, budget);
            char_count += head.chars().count();
            if !head.is_empty() {
                material_lines.push(head);
            }
        }
        truncated = true;
        break;
    }

    MaterialOutcome::Ready(InductionMaterial {
        workspace_id: workspace_id.to_string(),
        lines: material_lines,
        session_count: usable.len(),
        fact_count,
        char_count,
        truncated,
        dropped_noise,
    })
}

/// 按 `max_chars` 截断，**只在 char 边界切**（CJK 多字节不会被切坏）。
/// 返回 `(头部, 是否被截断)`。
pub fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut head = String::new();
    for (index, ch) in text.chars().enumerate() {
        if index >= max_chars {
            return (head, true);
        }
        head.push(ch);
    }
    (head, false)
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

/// 归一化 → 去重 → 过准入；被拒的行计入 `dropped_noise` 且不进材料。
#[allow(clippy::too_many_arguments)]
fn admittable_line(
    policy: &AdmissionPolicy,
    raw: &str,
    kind: AdmissionCandidateKind,
    source: MemorySource,
    seen: &mut HashSet<String>,
    lines: &mut Vec<String>,
    dropped_noise: &mut usize,
) -> bool {
    let normalized = normalize_content(raw);
    if normalized.is_empty() || !seen.insert(normalized.clone()) {
        return false;
    }
    let candidate = MemoryCandidate {
        content: normalized.as_str(),
        source,
        kind,
    };
    match policy.evaluate(&candidate) {
        Admission::Allow => {
            lines.push(normalized);
            true
        }
        Admission::Reject { .. } => {
            *dropped_noise += 1;
            false
        }
    }
}

/// 生成给模型的归纳指令：**只输出 JSON**，字段与文档 §2.2 的 schema 一致。
///
/// 只有 [`MaterialOutcome::Ready`] 才能拿到 [`InductionMaterial`]，因此「材料不足不产 prompt」
/// 是类型层面的保证，不靠调用方自觉。
pub fn induction_prompt(material: &InductionMaterial, limits: &InductionThresholds) -> String {
    let truncation_note = if material.truncated {
        "，已按上限截断"
    } else {
        ""
    };
    let mut prompt = String::new();
    prompt.push_str(&format!(
        "你在为工作区 {} 归纳可长期复用的记忆候选。\n",
        material.workspace_id
    ));
    prompt.push_str("只输出 JSON，不要解释，不要 markdown 代码块。schema：\n");
    prompt.push_str(
        "{\"candidates\":[{\"content\":\"…\",\"kind\":\"assistant_behavior|preference|fact|other\",\
         \"scope\":\"global|workspace\",\"confidence\":0.0,\"rationale\":\"…\",\
         \"evidence\":[\"session_id\"]}]}\n",
    );
    prompt.push_str("硬约束：\n");
    prompt.push_str("- content 一句话、可独立阅读，不得复述会话正文或工具输出；\n");
    prompt.push_str("- kind=assistant_behavior 指与助手协作方式的稳定约定；\n");
    prompt.push_str("- scope=global 只用于跨工作区成立的偏好或助手行为；\n");
    prompt.push_str("- evidence 只能引用材料里出现过的 session id，幻觉证据会被丢弃；\n");
    prompt.push_str(&format!(
        "- 最多 {} 条，按 confidence * evidence_count 降序；\n",
        limits.max_candidates
    ));
    prompt.push_str("- 没有可归纳内容时输出 {\"candidates\":[]}。\n");
    prompt.push_str(&format!(
        "材料（每行一条，共 {} 字符{}）：\n",
        material.char_count, truncation_note
    ));
    prompt.push_str(&material.lines.join("\n"));
    prompt
}

/// 模型给的候选类别（文档 §2.2）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InductionKind {
    AssistantBehavior,
    Preference,
    Fact,
    Other,
}

impl InductionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AssistantBehavior => "assistant_behavior",
            Self::Preference => "preference",
            Self::Fact => "fact",
            Self::Other => "other",
        }
    }
}

/// 候选的适用范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InductionScope {
    Global,
    Workspace,
}

impl InductionScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Workspace => "workspace",
        }
    }
}

/// 一条模型归纳出的候选。`content` / `kind` / `scope` / `confidence` 均为必填，
/// 缺字段一律报 [`InductionError::Shape`]，不静默补默认值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InducedCandidate {
    pub content: String,
    pub kind: InductionKind,
    pub scope: InductionScope,
    pub confidence: f64,
    #[serde(default)]
    pub rationale: String,
    #[serde(default)]
    pub evidence: Vec<String>,
}

impl InducedCandidate {
    /// 去空后的证据会话数。
    pub fn evidence_count(&self) -> usize {
        self.evidence
            .iter()
            .filter(|id| !id.trim().is_empty())
            .count()
    }

    /// 截断排序分：`confidence * evidence_count`（文档 §2.2）。
    pub fn score(&self) -> f64 {
        self.confidence * self.evidence_count() as f64
    }
}

/// 解析/校验失败。**本模块不重试**，重试策略归调用方（文档 §2.5）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InductionError {
    /// 根本不是 JSON（空输出、半截输出、非 JSON 文本）。
    NotJson(String),
    /// JSON 合法但不符合 schema（缺字段、类型不符、enum 取值非法）。
    Shape(String),
}

impl InductionError {
    pub fn reason(&self) -> &str {
        match self {
            Self::NotJson(reason) | Self::Shape(reason) => reason,
        }
    }
}

impl std::fmt::Display for InductionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotJson(reason) => write!(f, "induction output is not JSON: {reason}"),
            Self::Shape(reason) => write!(f, "induction output shape mismatch: {reason}"),
        }
    }
}

impl std::error::Error for InductionError {}

/// 被拒候选的审计记录：拒绝它的规则名 + 原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RejectedCandidate {
    /// 触发拒绝的稳定标识：准入规则名，或本模块的 `unknown_evidence_session` /
    /// `over_candidate_limit`。
    pub rule: String,
    pub reason: String,
    pub content: String,
}

impl RejectedCandidate {
    pub fn note(&self) -> String {
        format!("{}: {}", self.rule, self.reason)
    }
}

/// 解析结果：通过的候选 + 被拒候选的结构化审计。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ParseOutcome {
    pub accepted: Vec<InducedCandidate>,
    pub rejected: Vec<RejectedCandidate>,
}

impl ParseOutcome {
    pub fn candidates(&self) -> &[InducedCandidate] {
        &self.accepted
    }

    pub fn into_candidates(self) -> Vec<InducedCandidate> {
        self.accepted
    }

    /// 拒绝理由的单行列表，用于写 `memory-ops` 审计。
    pub fn rejection_notes(&self) -> Vec<String> {
        self.rejected.iter().map(RejectedCandidate::note).collect()
    }
}

#[derive(Debug, Deserialize)]
struct InductionEnvelope {
    candidates: Vec<InducedCandidate>,
}

/// 解析模型输出。**首遍失败即返回错误**，本函数不重试。
///
/// 解析后逐条过 [`crate::admission`]：被拒的**不进入** [`ParseOutcome::accepted`]，
/// 但会带规则名与原因进 [`ParseOutcome::rejected`]。
pub fn parse_candidates(raw: &str) -> Result<ParseOutcome, InductionError> {
    let body = strip_code_fence(raw);
    if body.is_empty() {
        return Err(InductionError::NotJson("模型输出为空".to_string()));
    }
    let envelope: InductionEnvelope = serde_json::from_str(body).map_err(|err| {
        if err.is_syntax() || err.is_eof() {
            InductionError::NotJson(err.to_string())
        } else {
            InductionError::Shape(err.to_string())
        }
    })?;

    let policy = AdmissionPolicy::default();
    let mut outcome = ParseOutcome::default();
    for candidate in envelope.candidates {
        let verdict = policy.evaluate(&MemoryCandidate::semantic(
            &candidate.content,
            MemorySource::Inferred,
        ));
        match verdict {
            Admission::Allow => outcome.accepted.push(candidate),
            Admission::Reject { rule, reason } => outcome.rejected.push(RejectedCandidate {
                rule: rule.to_string(),
                reason,
                content: candidate.content.clone(),
            }),
        }
    }
    Ok(outcome)
}

/// 容忍模型把 JSON 包在 markdown 代码块里；其余情况原样返回。
fn strip_code_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if !trimmed.starts_with("```") {
        return trimmed;
    }
    let inner = match trimmed.find('\n') {
        Some(index) => &trimmed[index + 1..],
        None => return trimmed,
    };
    match inner.rfind("```") {
        Some(end) => inner[..end].trim(),
        None => inner.trim(),
    }
}

/// 二次校验：证据会话必须真实存在（防幻觉）；超过条数上限的按
/// `confidence * evidence_count` 降序截断。
///
/// `known_sessions` 为空 = 没有任何可核实的会话台账：此时**带证据**的候选一律丢弃
/// （无法证伪的证据不允许进候选池，否则幻觉证据可能在台账缺失时直接自动升格），
/// 不带证据的候选仍按 `evidence_count < min` 的规则留在队列里。
pub fn vet_candidates(
    mut outcome: ParseOutcome,
    known_sessions: &[String],
    limits: &InductionThresholds,
) -> ParseOutcome {
    let known: HashSet<&str> = known_sessions
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .collect();

    let mut vetted = ParseOutcome::default();
    for candidate in outcome.accepted.drain(..) {
        let hallucinated = candidate
            .evidence
            .iter()
            .find(|id| !known.contains(id.trim()));
        match hallucinated {
            Some(unknown) => vetted.rejected.push(RejectedCandidate {
                rule: "unknown_evidence_session".to_string(),
                reason: format!("evidence 指向不存在的会话: {unknown}"),
                content: candidate.content,
            }),
            None => vetted.accepted.push(candidate),
        }
    }
    vetted.rejected.extend(outcome.rejected);

    if vetted.accepted.len() > limits.max_candidates {
        vetted.accepted.sort_by(|left, right| {
            right
                .score()
                .partial_cmp(&left.score())
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let overflow = vetted.accepted.split_off(limits.max_candidates);
        for candidate in overflow {
            vetted.rejected.push(RejectedCandidate {
                rule: "over_candidate_limit".to_string(),
                reason: format!("超出 induction_max_candidates={}", limits.max_candidates),
                content: candidate.content,
            });
        }
    }
    vetted
}

/// 三路车道（文档 §2.3）。**任何车道都不写 pinned**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    AutoPromote,
    Tentative,
    Queue,
}

impl Lane {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoPromote => "auto_promote",
            Self::Tentative => "tentative",
            Self::Queue => "queue",
        }
    }
}

/// 定车道：按文档 §2.3 的有序规则，先命中先定。
///
/// 只有 `assistant_behavior` + 高置信 + 足够证据才自动升格；其余最高只能到 tentative。
pub fn classify(
    candidate: &InducedCandidate,
    allow_inferred: bool,
    limits: &InductionThresholds,
) -> Lane {
    let auto_promote = candidate.kind == InductionKind::AssistantBehavior
        && candidate.confidence >= limits.auto_promote_min_confidence
        && candidate.evidence_count() >= limits.min_evidence_sessions;
    if auto_promote {
        return Lane::AutoPromote;
    }
    if candidate.confidence >= limits.tentative_floor && allow_inferred {
        return Lane::Tentative;
    }
    Lane::Queue
}

/// 一次候选落库意图。`pinned` 恒为 `false`：归纳路径结构上没有「直写 pinned」这条边。
#[derive(Debug, Clone)]
pub struct WriteIntent {
    pub lane: Lane,
    pub namespace: String,
    pub weight: f64,
    pub status: &'static str,
    pub pinned: bool,
    pub writer: &'static str,
    pub source: MemorySource,
    pub candidate_key: String,
}

/// 按车道给落库意图。`auto_promote` 写 `__global__`（权重 0.75，非 pinned）；
/// 其余车道只在本工作区排队，不构成任何升格。
pub fn write_intent(candidate: &InducedCandidate, workspace_id: &str, lane: Lane) -> WriteIntent {
    let (namespace, weight, status, writer) = match lane {
        Lane::AutoPromote => (
            GLOBAL_NAMESPACE.to_string(),
            AUTO_PROMOTE_WEIGHT,
            "auto_promoted",
            "Induced{auto:true}",
        ),
        Lane::Tentative => (
            namespace_for(candidate.scope, workspace_id),
            TENTATIVE_WEIGHT,
            "pending",
            "Induced{auto:false}",
        ),
        Lane::Queue => (
            namespace_for(candidate.scope, workspace_id),
            0.0,
            "pending",
            "Induced{auto:false}",
        ),
    };
    WriteIntent {
        lane,
        namespace,
        weight,
        status,
        pinned: false,
        writer,
        source: MemorySource::Inferred,
        candidate_key: candidate_key(candidate, workspace_id),
    }
}

/// 命名空间：`global` → [`GLOBAL_NAMESPACE`]，`workspace` → 工作区 id。
pub fn namespace_for(scope: InductionScope, workspace_id: &str) -> String {
    match scope {
        InductionScope::Global => GLOBAL_NAMESPACE.to_string(),
        InductionScope::Workspace => workspace_id.trim().to_string(),
    }
}

/// 稳定幂等键（文档 §2.4）：`hash(namespace, scope, normalize(content))`。
///
/// 不含时间戳、随机值与会话 id：同一内容重跑必然命中同一行，调用方据此 `seen_count += 1`。
pub fn candidate_key(candidate: &InducedCandidate, workspace_id: &str) -> String {
    let namespace = namespace_for(candidate.scope, workspace_id);
    let payload = format!(
        "{namespace}\u{1f}{}\u{1f}{}",
        candidate.scope.as_str(),
        normalize_content(&candidate.content)
    );
    let (low, high) = fnv1a128(payload.as_bytes());
    format!("cand_{high:016x}{low:016x}")
}

/// 是否同一候选（幂等键相等）。
pub fn same_candidate(
    left: &InducedCandidate,
    right: &InducedCandidate,
    workspace_id: &str,
) -> bool {
    candidate_key(left, workspace_id) == candidate_key(right, workspace_id)
}

/// 内容规范化：去首尾空白、空白串折叠为单空格、大小写归一（Unicode 感知）。
pub fn normalize_content(content: &str) -> String {
    let mut out = String::with_capacity(content.len());
    let mut pending_space = false;
    for ch in content.trim().chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        for lower in ch.to_lowercase() {
            out.push(lower);
        }
    }
    out
}

/// FNV-1a 64。自己实现而不依赖 `DefaultHasher`：后者不保证跨 Rust 版本稳定，
/// 而幂等键要落库、要跨进程与跨版本复现。
fn fnv1a(bytes: &[u8], offset_basis: u64) -> u64 {
    let mut hash = offset_basis;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn fnv1a128(bytes: &[u8]) -> (u64, u64) {
    (
        fnv1a(bytes, 0xcbf2_9ce4_8422_2325),
        fnv1a(bytes, 0x8422_2325_cbf2_9ce4),
    )
}

/// 两条内容的 token 集合 Jaccard 相似度（复用既有 CJK bigram 分词，不另造）。
pub fn token_overlap(left: &str, right: &str) -> f64 {
    let left_tokens: HashSet<String> = tokenize(left).into_iter().collect();
    let right_tokens: HashSet<String> = tokenize(right).into_iter().collect();
    if left_tokens.is_empty() || right_tokens.is_empty() {
        return 0.0;
    }
    let intersection = left_tokens.intersection(&right_tokens).count() as f64;
    let union = left_tokens.union(&right_tokens).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        intersection / union
    }
}

/// 新候选是否语义覆盖旧候选（同 kind、同 scope 且 token 重叠达阈值）→ 旧行标 `superseded`。
pub fn is_probable_successor(
    new: &InducedCandidate,
    old: &InducedCandidate,
    overlap_threshold: f64,
) -> bool {
    new.kind == old.kind
        && new.scope == old.scope
        && token_overlap(&new.content, &old.content) >= overlap_threshold
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, digest: &str) -> SessionSummaryInput {
        SessionSummaryInput {
            session_id: id.to_string(),
            digest_line: digest.to_string(),
            status: Some("completed".to_string()),
            files: Vec::new(),
            conclusion: None,
        }
    }

    fn cand(content: &str, confidence: f64, evidence: &[&str]) -> InducedCandidate {
        InducedCandidate {
            content: content.to_string(),
            kind: InductionKind::Preference,
            scope: InductionScope::Workspace,
            confidence,
            rationale: String::new(),
            evidence: evidence.iter().map(|id| id.to_string()).collect(),
        }
    }

    const BEHAVIOUR: &str = "与本项目协作时，先跑通单测再提交，避免污染主分支。";
    const PREFERENCE: &str = "用户偏好把设计文档统一放在 docs/design 目录下维护。";

    #[test]
    fn insufficient_material_early_returns_and_yields_no_prompt() {
        let sessions = vec![
            session("s1", "实现了记忆归纳的材料构建"),
            session("s2", "补齐了归纳单测"),
        ];
        let outcome = build_material("ws", &sessions, &[], &InductionThresholds::default());
        assert!(!outcome.is_ready());
        assert!(outcome.material().is_none());
        match &outcome {
            MaterialOutcome::Insufficient { sessions, required } => {
                assert_eq!(*sessions, 2);
                assert_eq!(*required, 3);
            }
            MaterialOutcome::Ready(_) => panic!("材料不足时不应产出材料"),
        }
    }

    #[test]
    fn oversized_material_is_truncated_at_char_boundary() {
        let sessions: Vec<SessionSummaryInput> = (0..3)
            .map(|index| session(&format!("s{index}"), &"中文摘要".repeat(200)))
            .collect();
        let limits = InductionThresholds {
            max_input_chars: 25,
            ..Default::default()
        };
        let material = build_material("ws", &sessions, &[], &limits)
            .into_material()
            .expect("三條终态会话应产生材料");
        assert!(material.truncated);
        assert_eq!(material.char_count, 25);
        assert!(material.lines.iter().all(|line| line.chars().count() <= 25));
        let head = &material.lines[0];
        assert_eq!(head.chars().count(), 25);
        assert!(head.starts_with("[session:s0] 中文摘要"));
        assert!(std::str::from_utf8(head.as_bytes()).is_ok());
        assert_eq!(truncate_chars("中文摘要", 2), ("中文".to_string(), true));
        assert_eq!(truncate_chars("中文", 5), ("中文".to_string(), false));
    }

    #[test]
    fn normal_json_parses_and_classifies_into_documented_lanes() {
        let raw = format!(
            concat!(
                "{{\"candidates\":[",
                "{{\"content\":\"{behaviour}\",\"kind\":\"assistant_behavior\",\"scope\":\"global\",",
                "\"confidence\":0.92,\"rationale\":\"多次要求\",\"evidence\":[\"s1\",\"s2\",\"s3\"]}},",
                "{{\"content\":\"{preference}\",\"kind\":\"preference\",\"scope\":\"workspace\",",
                "\"confidence\":0.70,\"rationale\":\"重复偏好\",\"evidence\":[\"s1\"]}}",
                "]}}"
            ),
            behaviour = BEHAVIOUR,
            preference = PREFERENCE
        );
        let outcome = parse_candidates(&raw).expect("合法 JSON 应解析成功");
        assert_eq!(outcome.rejected, Vec::new());
        assert_eq!(outcome.accepted.len(), 2);

        let limits = InductionThresholds::default();
        let behaviour = &outcome.accepted[0];
        assert_eq!(behaviour.kind, InductionKind::AssistantBehavior);
        assert_eq!(behaviour.evidence_count(), 3);
        assert_eq!(classify(behaviour, true, &limits), Lane::AutoPromote);

        let preference = &outcome.accepted[1];
        assert_eq!(classify(preference, true, &limits), Lane::Tentative);
        assert_eq!(classify(preference, false, &limits), Lane::Queue);

        let mut strong_preference = preference.clone();
        strong_preference.confidence = 0.99;
        strong_preference.evidence = vec!["s1".into(), "s2".into(), "s3".into()];
        assert_eq!(classify(&strong_preference, true, &limits), Lane::Tentative);

        let mut weak_behaviour = behaviour.clone();
        weak_behaviour.evidence = vec!["s1".into()];
        assert_eq!(classify(&weak_behaviour, true, &limits), Lane::Tentative);

        let auto = write_intent(behaviour, "ws", Lane::AutoPromote);
        assert!(!auto.pinned, "归纳路径不得产出 pinned 写入");
        assert_eq!(auto.namespace, GLOBAL_NAMESPACE);
        assert_eq!(auto.weight, AUTO_PROMOTE_WEIGHT);
        assert_eq!(auto.status, "auto_promoted");
        assert!(!write_intent(preference, "ws", Lane::Tentative).pinned);
        assert!(!write_intent(preference, "ws", Lane::Queue).pinned);
    }

    #[test]
    fn runtime_noise_candidate_is_rejected_with_audit_reason() {
        let raw = r#"{"candidates":[
            {"content":"(stopped: wall clock budget 1000s reached)","kind":"fact","scope":"workspace","confidence":0.9,"rationale":"运行噪声","evidence":["s1"]},
            {"content":"与本项目协作时，先跑通单测再提交，避免污染主分支。","kind":"assistant_behavior","scope":"global","confidence":0.9,"rationale":"","evidence":["s1"]}
        ]}"#;
        let outcome = parse_candidates(raw).expect("合法 JSON 应解析成功");
        assert_eq!(outcome.accepted.len(), 1);
        assert_eq!(outcome.rejected.len(), 1);
        let rejected = &outcome.rejected[0];
        assert_eq!(rejected.rule, "process_noise");
        assert!(!rejected.reason.is_empty());
        assert!(rejected.note().starts_with("process_noise"));
        assert!(rejected.content.contains("wall clock"));
        assert_eq!(outcome.rejection_notes().len(), 1);
    }

    #[test]
    fn malformed_output_errors_instead_of_panicking() {
        assert!(matches!(
            parse_candidates("这不是 JSON"),
            Err(InductionError::NotJson(_))
        ));
        assert!(matches!(
            parse_candidates("   "),
            Err(InductionError::NotJson(_))
        ));

        let missing_confidence = r#"{"candidates":[{"content":"用户偏好把设计文档统一放在 docs/design 目录下维护。","kind":"preference","scope":"workspace"}]}"#;
        assert!(matches!(
            parse_candidates(missing_confidence),
            Err(InductionError::Shape(_))
        ));

        let bad_kind = r#"{"candidates":[{"content":"用户偏好把设计文档统一放在 docs/design 目录下维护。","kind":"nonsense","scope":"workspace","confidence":0.5}]}"#;
        assert!(matches!(
            parse_candidates(bad_kind),
            Err(InductionError::Shape(_))
        ));

        assert!(matches!(
            parse_candidates("[1,2]"),
            Err(InductionError::Shape(_))
        ));
        assert!(matches!(
            parse_candidates("{\"items\":[]}"),
            Err(InductionError::Shape(_))
        ));
        assert!(parse_candidates("{\"candidates\":[]}")
            .expect("空候选是合法输出")
            .accepted
            .is_empty());
    }

    #[test]
    fn candidate_key_is_stable_across_whitespace_and_case() {
        let base = cand("Prefer Cargo Test Before Commit", 0.7, &[]);
        let noisy = cand("  prefer   cargo\ttest\nbefore commit  ", 0.4, &[]);
        assert_eq!(
            normalize_content(&base.content),
            "prefer cargo test before commit"
        );
        assert_eq!(
            normalize_content(&base.content),
            normalize_content(&noisy.content)
        );
        assert_eq!(candidate_key(&base, "ws"), candidate_key(&noisy, "ws"));
        assert!(same_candidate(&base, &noisy, "ws"));
        assert_eq!(candidate_key(&noisy, "ws"), candidate_key(&noisy, "ws"));

        assert_ne!(candidate_key(&base, "ws"), candidate_key(&base, "other-ws"));
        let mut global = base.clone();
        global.scope = InductionScope::Global;
        assert_ne!(candidate_key(&base, "ws"), candidate_key(&global, "ws"));
        assert_eq!(
            namespace_for(InductionScope::Global, "ws"),
            GLOBAL_NAMESPACE
        );
        assert_eq!(namespace_for(InductionScope::Workspace, " ws "), "ws");
    }

    #[test]
    fn vetting_drops_hallucinated_evidence_then_caps_by_score() {
        let known = vec!["s1".to_string(), "s2".to_string(), "s3".to_string()];
        let outcome = ParseOutcome {
            accepted: vec![
                cand(
                    "单测通过后再提交，避免污染主分支。",
                    0.9,
                    &["s1", "s2", "s3"],
                ),
                cand("设计文档统一放在 docs/design 目录。", 0.8, &["s1", "s9"]),
            ],
            rejected: Vec::new(),
        };
        let vetted = vet_candidates(outcome, &known, &InductionThresholds::default());
        assert_eq!(vetted.accepted.len(), 1);
        assert_eq!(vetted.rejected.len(), 1);
        assert_eq!(vetted.rejected[0].rule, "unknown_evidence_session");
        assert!(vetted.rejected[0].note().contains("s9"));

        let overflow = ParseOutcome {
            accepted: vec![
                cand(
                    "单测通过后再提交，避免污染主分支。",
                    0.9,
                    &["s1", "s2", "s3"],
                ),
                cand(
                    "设计文档统一放在 docs/design 目录。",
                    0.4,
                    &["s1", "s1", "s1"],
                ),
            ],
            rejected: Vec::new(),
        };
        let limits = InductionThresholds {
            max_candidates: 1,
            ..Default::default()
        };
        let capped = vet_candidates(overflow, &known, &limits);
        assert_eq!(capped.accepted.len(), 1);
        assert_eq!(capped.accepted[0].confidence, 0.9);
        assert_eq!(capped.rejected[0].rule, "over_candidate_limit");

        let skipped = vet_candidates(
            ParseOutcome {
                accepted: vec![cand("单测通过后再提交，避免污染主分支。", 0.9, &["s9"])],
                rejected: Vec::new(),
            },
            &[],
            &InductionThresholds::default(),
        );
        assert!(skipped.accepted.is_empty());

        let left = cand("提交前先跑通单测", 0.9, &[]);
        let right = cand("提交前请先跑通单测", 0.9, &[]);
        assert!(token_overlap(&left.content, &right.content) > 0.6);
        assert!(is_probable_successor(&left, &right, 0.6));
    }
}
