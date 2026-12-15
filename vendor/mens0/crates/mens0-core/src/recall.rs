use std::collections::{HashMap, HashSet};

use mens0_contract::{Episode, RecallCue, RecallPlan, SemanticEntry, SkillHint};

use crate::embed::{cosine, sparse_embed};
use crate::recall_terms::{episode_search, lexical_terms, path_key, paths_in_text};

#[derive(Debug, Clone)]
pub struct RecallPolicy {
    pub min_effective_weight: f32,
    pub top_k_semantic: usize,
    pub top_k_episode: usize,
    pub min_score: f32,
    pub verified_threshold: f32,
    /// 启用 lexical + 稀疏向量 cosine 融合（无需外部 embedding API）。
    pub hybrid_recall: bool,
    /// 融合权重：`final = (1-w)*lexical + w*vector`。
    pub hybrid_vector_weight: f32,
    /// 实体图多跳扩展（0 = 关闭）。
    pub graph_recall_hops: u32,
}

impl Default for RecallPolicy {
    fn default() -> Self {
        Self {
            min_effective_weight: 0.25,
            top_k_semantic: 8,
            top_k_episode: 4,
            min_score: 0.10,
            verified_threshold: 0.9,
            hybrid_recall: true,
            hybrid_vector_weight: 0.4,
            graph_recall_hops: 2,
        }
    }
}

pub fn plan_recall(
    cue: &RecallCue,
    semantic: &[SemanticEntry],
    episodes: &[Episode],
    skill_hints: Vec<SkillHint>,
    policy: &RecallPolicy,
) -> RecallPlan {
    plan_recall_with_graph(cue, semantic, episodes, skill_hints, policy, &HashSet::new())
}

pub fn plan_recall_with_graph(
    cue: &RecallCue,
    semantic: &[SemanticEntry],
    episodes: &[Episode],
    skill_hints: Vec<SkillHint>,
    policy: &RecallPolicy,
    graph_ids: &HashSet<String>,
) -> RecallPlan {
    let query = lexical_terms(&cue.user_prompt);
    let q_vec = (policy.hybrid_recall && !query.is_empty())
        .then(|| sparse_embed(&cue.user_prompt, 256));
    let active_paths: HashSet<_> = cue.active_coverage.iter()
        .map(|reference| path_key(&reference.path))
        .chain(paths_in_text(&cue.user_prompt))
        .collect();
    let eligible: Vec<_> = semantic.iter()
        .filter(|entry| !entry.revoked && entry.effective_weight >= policy.min_effective_weight)
        .collect();
    let documents: Vec<_> = eligible.iter().map(|entry| lexical_terms(&entry.content)).collect();
    let lexical = LexicalRanker::new(&query, &documents);
    let mut sem_scored: Vec<_> = eligible.iter().zip(documents.iter())
        .filter_map(|(&entry, terms)| {
            let lexical = lexical.score(terms);
            let in_graph = graph_ids.contains(&entry.id);
            let path_match = !active_paths.is_empty()
                && paths_in_text(&entry.content).any(|path| active_paths.contains(&path));
            if lexical == 0.0 && !in_graph && !path_match && policy.min_score > 0.0 {
                return None;
            }
            let score = score_semantic(lexical, q_vec.as_deref(), entry, policy)
                + entry.effective_weight * if path_match { 0.55 } else if in_graph { 0.2 } else { 0.0 };
            (score >= policy.min_score).then_some((score, entry))
        })
        .collect();
    sem_scored.sort_by(|a, b| b.0.total_cmp(&a.0));

    let mut out_sem: Vec<SemanticEntry> = eligible.iter().copied()
        .filter(|entry| entry.source.is_verified(entry.confidence, policy.verified_threshold))
        .take(20)
        .cloned()
        .collect();
    let pinned: HashSet<_> = out_sem.iter().map(|entry| entry.id.as_str()).collect();
    let ranked: Vec<_> = sem_scored.into_iter().map(|(_, entry)| entry)
        .filter(|entry| !pinned.contains(entry.id.as_str()))
        .take(policy.top_k_semantic)
        .cloned()
        .collect();
    out_sem.extend(ranked);

    let mut ep_scored = Vec::new();
    if !episodes.is_empty() {
        let search = episode_search(cue);
        let documents: Vec<_> = episodes.iter().map(|entry| {
            lexical_terms(&format!("{} {} {}", entry.title, entry.narrative, entry.outcome_excerpt))
        }).collect();
        let lexical = LexicalRanker::new(&query, &documents);
        let explicitly_named: HashSet<_> = paths_in_text(&cue.user_prompt).collect();
        for (entry, terms) in episodes.iter().zip(documents) {
            if entry.revoked || search.recorded_in.is_some_and(|(start, end)| {
                !(start..end).contains(&entry.created_at_ms)
            }) {
                continue;
            }
            let files: HashSet<_> = entry.files_changed.iter().map(|path| path_key(path)).collect();
            let matches = cue.active_coverage.iter().filter(|active| {
                let path = path_key(&active.path);
                let mut same_file = entry.coverage.iter().filter(|reference| path_key(&reference.path) == path);
                if let Some(first) = same_file.next() {
                    std::iter::once(first).chain(same_file).any(|reference| {
                        active.start_line <= reference.end_line && reference.start_line <= active.end_line
                    })
                } else {
                    files.contains(&path)
                }
            }).count();
            let cov = matches as f32 / cue.active_coverage.len().max(1) as f32;
            let named = explicitly_named.iter().any(|path| files.contains(path)
                || entry.coverage.iter().any(|reference| path_key(&reference.path) == *path));
            let score = 0.55 * cov.max(if named { 1.0 } else { 0.0 }) + 0.45 * lexical.score(&terms);
            if search.recorded_in.is_some() || (score > 0.0 && score >= policy.min_score * 0.5) {
                ep_scored.push((score, entry));
            }
        }
        ep_scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    }

    RecallPlan {
        semantic: out_sem,
        episodes: ep_scored
            .into_iter()
            .take(policy.top_k_episode)
            .map(|(_, e)| e.clone())
            .collect(),
        skill_hints,
    }
}

fn score_semantic(
    lexical: f32,
    q_vec: Option<&[f32]>,
    e: &SemanticEntry,
    policy: &RecallPolicy,
) -> f32 {
    let mut s = if let Some(qv) = q_vec {
        if policy.hybrid_recall {
            let dv = sparse_embed(&e.content, qv.len());
            let w = policy.hybrid_vector_weight.clamp(0.0, 1.0);
            (1.0 - w) * lexical + w * cosine(qv, &dv).max(0.0)
        } else {
            lexical
        }
    } else {
        lexical
    };
    if e.source
        .is_verified(e.confidence, policy.verified_threshold)
    {
        s += 0.15;
    }
    s * e.effective_weight
}

/// 按 query 向量与候选向量的余弦重排，返回前 `top_k` 条。
///
/// `doc_vecs` 必须与 `candidates` 一一对应；维度不一致时 [`cosine`] 给 0 分，
/// 该条排到后面而不是让整次召回失败（embedding 后端换模型时会出现这种情况）。
///
/// 排序是**稳定**的：分数相同时保持词法召回给出的相对顺序，避免同一 query 在
/// 两次调用间抖动。
pub fn rank_by_embedding(
    candidates: &[SemanticEntry],
    doc_vecs: &[Vec<f32>],
    q_vec: &[f32],
    top_k: usize,
) -> Vec<SemanticEntry> {
    let mut scored: Vec<(f32, usize, &SemanticEntry)> = candidates
        .iter()
        .enumerate()
        .zip(doc_vecs.iter())
        .map(|((i, e), v)| (cosine(q_vec, v), i, e))
        .collect();
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(&b.1))
    });
    scored
        .into_iter()
        .take(top_k)
        .map(|(_, _, e)| e.clone())
        .collect()
}

/// IDF weights are measured inside this workspace's eligible candidate set.
struct LexicalRanker<'a> {
    weights: HashMap<&'a str, f32>,
    normalizer: f32,
}

impl<'a> LexicalRanker<'a> {
    fn new(query: &'a [String], documents: &[Vec<String>]) -> Self {
        let mut frequencies: HashMap<_, usize> = query.iter()
            .map(|term| (term.as_str(), 0)).collect();
        for document in documents {
            for term in document {
                if let Some(frequency) = frequencies.get_mut(term.as_str()) {
                    *frequency += 1;
                }
            }
        }
        let weights: HashMap<_, _> = frequencies.into_iter().map(|(term, frequency)| {
            let idf = if frequency == 0 {
                1.0
            } else {
                1.0 + ((documents.len() as f32 + 1.0) / (frequency as f32 + 1.0)).ln()
            };
            (term, idf)
        }).collect();
        let normalizer = query.iter().map(|term| {
            let weight = weights[term.as_str()];
            weight * weight
        }).sum::<f32>().sqrt().max(1.0);
        Self { weights, normalizer }
    }

    fn score(&self, document: &[String]) -> f32 {
        document.iter().filter_map(|term| self.weights.get(term.as_str())).sum::<f32>()
            / self.normalizer
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mens0_contract::MemorySource;

    fn entry(id: &str, content: &str) -> SemanticEntry {
        SemanticEntry {
            id: id.into(),
            workspace_id: "/w".into(),
            content: content.into(),
            source: MemorySource::UserConfirmed,
            confidence: 1.0,
            base_weight: 1.0,
            effective_weight: 1.0,
            recall_count: 0,
            provenance: Default::default(),
            last_recalled_ms: 0,
            created_at_ms: 0,
            supersedes: None,
            revoked: false,
        }
    }

    #[test]
    fn aliases_do_not_require_looser_matching_for_unrelated_cjk_queries() {
        let mut release = entry("release", "移动端包体积上限是 30 MB");
        release.source = MemorySource::UserSaid;
        release.confidence = 0.6;
        release.effective_weight = 0.6;
        let mut cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: "安装包最大允许多大".into(),
            active_coverage: Vec::new(),
        };
        let policy = RecallPolicy::default();
        let evidence = &[release];
        assert_eq!(plan_recall(&cue, evidence, &[], vec![], &policy).semantic.len(), 1);
        cue.user_prompt = "海洋潮汐几点开始".into();
        assert!(plan_recall(&cue, evidence, &[], vec![], &policy).semantic.is_empty());
    }

    #[test]
    fn paraphrase_with_zero_lexical_overlap_wins_on_vector() {
        // 词法上零交集：正文里没有 "tests" / "wsl" 任何 token。
        let candidates = vec![
            entry("a", "npm ci in the pipeline"),
            entry("b", "Java 测试得在 Linux 下执行"),
        ];
        let q_vec = vec![1.0, 0.0, 0.0, 0.0];
        let doc_vecs = vec![vec![0.0, 1.0, 0.0, 0.0], vec![1.0, 0.0, 0.0, 0.0]];
        let ranked = rank_by_embedding(&candidates, &doc_vecs, &q_vec, 2);
        assert_eq!(ranked[0].id, "b");
    }

    #[test]
    fn truncates_to_top_k_and_keeps_lexical_order_on_ties() {
        let candidates = vec![entry("a", "x"), entry("b", "y"), entry("c", "z")];
        let q_vec = vec![1.0, 0.0];
        let doc_vecs = vec![vec![1.0, 0.0], vec![1.0, 0.0], vec![1.0, 0.0]];
        let ranked = rank_by_embedding(&candidates, &doc_vecs, &q_vec, 2);
        assert_eq!(
            ranked.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }

    #[test]
    fn dimension_mismatch_scores_zero_instead_of_failing() {
        let candidates = vec![entry("a", "x"), entry("b", "y")];
        let q_vec = vec![1.0, 0.0];
        let doc_vecs = vec![vec![0.0, 1.0], vec![1.0, 0.0, 0.0]];
        let ranked = rank_by_embedding(&candidates, &doc_vecs, &q_vec, 2);
        assert_eq!(ranked[0].id, "a");
        assert_eq!(ranked.len(), 2);
    }
}
