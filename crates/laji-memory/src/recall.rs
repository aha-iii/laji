//! Recall 注入计划：pinned + query recall + capped tentative。

use laji_core::{MemoryEntry, MemoryInjectionMode, MemorySource};

use crate::format::format_for_context;
use crate::policy::MemoryPolicy;
use crate::tokenize::tokenize;

/// 一次注入计划。
#[derive(Debug, Clone)]
pub struct MemoryInjectionPlan {
    pub entries: Vec<MemoryEntry>,
}

/// 从全量 active 条目构建注入子集。
pub fn plan_injection(
    all: &[MemoryEntry],
    query: &str,
    policy: &MemoryPolicy,
) -> MemoryInjectionPlan {
    let active: Vec<&MemoryEntry> = all.iter().filter(|e| !e.revoked).collect();
    let mut selected: Vec<MemoryEntry> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    match policy.injection_mode {
        MemoryInjectionMode::Minimal => {
            for e in active
                .iter()
                .filter(|e| is_pinned_verified(e, policy.verified_threshold))
            {
                if selected.len() >= policy.pinned_max_entries {
                    break;
                }
                push_entry(e, &mut selected, &mut seen);
            }
        }
        MemoryInjectionMode::Full => {
            for e in active.iter().filter(|e| is_semantic_injectable(e)) {
                push_entry(e, &mut selected, &mut seen);
            }
        }
        MemoryInjectionMode::Recall => {
            for e in active.iter().filter(|e| {
                is_semantic_injectable(e) && is_pinned_verified(e, policy.verified_threshold)
            }) {
                if selected.len() >= policy.pinned_max_entries {
                    break;
                }
                push_entry(e, &mut selected, &mut seen);
            }
            let q_tokens = tokenize(query);
            if !q_tokens.is_empty() {
                // 相关度只算一次：top-k 与 tentative 共用同一张分数表。
                // 旧实现给 tentative 用「遍历顺序」，无关旧条目会顶掉相关条目。
                let mut scored: Vec<(f32, &MemoryEntry)> = active
                    .iter()
                    .filter(|e| !seen.contains(&e.id) && is_semantic_injectable(e))
                    .map(|e| (score_entry(&q_tokens, &e.content), *e))
                    .collect();
                scored.sort_by(|a, b| {
                    b.0.partial_cmp(&a.0)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| b.1.created_at_ms.cmp(&a.1.created_at_ms))
                });
                for e in scored
                    .iter()
                    .filter(|(s, _)| *s >= policy.recall_min_score)
                    .take(policy.recall_top_k)
                    .map(|(_, e)| e)
                {
                    push_entry(e, &mut selected, &mut seen);
                }
                let mut tentative = 0usize;
                for (_, e) in scored.iter() {
                    if tentative >= policy.tentative_max_entries {
                        break;
                    }
                    if seen.contains(&e.id) || !is_tentative(e, policy.verified_threshold) {
                        continue;
                    }
                    push_entry(e, &mut selected, &mut seen);
                    tentative += 1;
                }
            }
        }
    }

    MemoryInjectionPlan { entries: selected }
}

pub fn format_plan(
    plan: &MemoryInjectionPlan,
    policy: &MemoryPolicy,
    max_chars: usize,
) -> Option<String> {
    format_for_context(&plan.entries, policy.verified_threshold, max_chars)
}

fn push_entry(
    e: &MemoryEntry,
    selected: &mut Vec<MemoryEntry>,
    seen: &mut std::collections::HashSet<String>,
) {
    if seen.insert(e.id.clone()) {
        selected.push(e.clone());
    }
}

fn is_pinned_verified(e: &MemoryEntry, threshold: f32) -> bool {
    matches!(
        e.source,
        MemorySource::UserConfirmed | MemorySource::ToolResult
    ) && e.confidence >= threshold
}

/// 语义注入是否接纳该条目：情景层的 `SessionDigest` **永不**注入。
///
/// 它是 Run 终态的会话尾巴摘录，属于会话正文而非可复用事实；只应出现在情景层
/// （会话摘要表 / UI 面板）。旧实现让它占 tentative 配额，实测使 prompt 的 Memory
/// 段充满 `(stopped: wall clock budget …)` 这类收尾桩
/// （`docs/design/memory-architecture-review.md` §4 L1）。
fn is_semantic_injectable(e: &MemoryEntry) -> bool {
    !matches!(e.source, MemorySource::SessionDigest)
}

fn is_tentative(e: &MemoryEntry, threshold: f32) -> bool {
    // `SessionDigest` 是 Run 终态的会话尾巴摘要，属于**情景层**，在语义注入里没有配额
    // （见 `docs/design/memory-architecture-review.md` §5.1）。
    !matches!(e.source, MemorySource::SessionDigest)
        && !e.source.is_verified(e.confidence, threshold)
}

fn score_entry(q_tokens: &[String], content: &str) -> f32 {
    let doc = tokenize(content);
    if doc.is_empty() || q_tokens.is_empty() {
        return 0.0;
    }
    let hits = q_tokens.iter().filter(|t| doc.contains(t)).count() as f32;
    hits / (q_tokens.len() as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::MemorySource;

    fn e(id: &str, content: &str, source: MemorySource) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: "/w".into(),
            content: content.into(),
            source,
            confidence: source.default_confidence(),
            created_at_ms: 0,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn recall_prefers_query_match() {
        let all = vec![
            e("1", "codename ALPHA", MemorySource::UserConfirmed),
            e("2", "unrelated database host", MemorySource::UserConfirmed),
        ];
        let policy = MemoryPolicy::default();
        let plan = plan_injection(&all, "what is codename", &policy);
        assert!(plan.entries.iter().any(|x| x.content.contains("ALPHA")));
    }

    #[test]
    fn session_digest_never_occupies_tentative_quota() {
        // 情景层的会话尾巴摘要在语义注入里没有配额（architecture-review §5.1）。
        let mut digest = e(
            "d1",
            "Session 修复登录态：只改了一处却还是掉线…",
            MemorySource::SessionDigest,
        );
        digest.confidence = 0.7;
        let policy = MemoryPolicy::default();
        let plan = plan_injection(&[digest], "修复登录态", &policy);
        assert!(plan.entries.is_empty(), "unexpected: {:?}", plan.entries);
    }

    #[test]
    fn session_digest_is_not_injected_even_in_full_mode() {
        let mut digest = e(
            "d1",
            "(stopped: wall clock budget of 1000s reached)",
            MemorySource::SessionDigest,
        );
        digest.confidence = 1.0;
        let policy = MemoryPolicy {
            injection_mode: laji_core::MemoryInjectionMode::Full,
            ..MemoryPolicy::default()
        };
        let plan = plan_injection(&[digest], "随便问问", &policy);
        assert!(plan.entries.is_empty(), "unexpected: {:?}", plan.entries);
    }

    #[test]
    fn tentative_is_ordered_by_relevance_not_iteration_order() {
        let mut irrelevant = e("a", "完全无关的视频编码参数", MemorySource::UserSaid);
        irrelevant.confidence = 0.8;
        let mut relevant = e("b", "部署方式是在 WSL 里跑 cargo", MemorySource::UserSaid);
        relevant.confidence = 0.8;
        let policy = MemoryPolicy::default();
        // 相关条目放在后面，旧实现按遍历顺序会让无关条目抢先占掉 tentative 名额。
        let plan = plan_injection(&[irrelevant, relevant], "部署方式是什么", &policy);
        assert_eq!(plan.entries.first().map(|e| e.id.as_str()), Some("b"));
    }

    #[test]
    fn cjk_memory_is_recallable() {
        let mut entry = e(
            "c",
            "这个项目的部署方式是 WSL 里跑 cargo",
            MemorySource::UserSaid,
        );
        entry.confidence = 0.8;
        let policy = MemoryPolicy::default();
        let plan = plan_injection(&[entry], "部署方式是什么", &policy);
        assert_eq!(plan.entries.len(), 1);
    }
}
