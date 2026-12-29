use std::collections::{HashMap, HashSet};

use mens0_contract::{Episode, RecallCue, RecallPlan, SemanticEntry, SkillHint};

use crate::embed::{cosine, sparse_embed};
use crate::recall_terms::{episode_search, lexical_terms, path_key, path_matches, paths_in_text};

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
    let prompt = crate::graph_index::query_without_paths(&cue.user_prompt);
    let query = lexical_terms(&prompt);
    let q_vec = (policy.hybrid_recall && !query.is_empty())
        .then(|| sparse_embed(&prompt, 256));
    let active_paths: HashSet<_> = cue.active_coverage.iter()
        .map(|reference| path_key(&reference.path))
        .chain(paths_in_text(&cue.user_prompt))
        .collect();
    let eligible: Vec<_> = semantic.iter()
        .filter(|entry| !entry.revoked && entry.effective_weight >= policy.min_effective_weight)
        .collect();
    // A path-only cue needs no per-document tokenization.
    let documents: Vec<_> = eligible
        .iter()
        .map(|entry| {
            if query.is_empty() {
                Vec::new()
            } else {
                lexical_terms(&entry.content)
            }
        })
        .collect();
    let lexical = LexicalRanker::new(&prompt, &query, &documents);
    let mut sem_scored: Vec<_> = eligible.iter().zip(documents.iter())
        .filter_map(|(&entry, terms)| {
            let lexical = lexical.score(terms);
            let in_graph = graph_ids.contains(&entry.id);
            let path_match = !active_paths.is_empty()
                && paths_in_text(&entry.content).any(|path| path_matches(&active_paths, &path));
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
        // A revoked or out-of-range episode must not affect IDF or suppress
        // evidence in the remaining episodes by matching a qualifier.
        let eligible: Vec<_> = episodes
            .iter()
            .filter(|entry| {
                !entry.revoked
                    && search.recorded_in.map_or(true, |(start, end)| {
                        (start..end).contains(&entry.created_at_ms)
                    })
            })
            .collect();
        let documents: Vec<_> = eligible.iter().map(|entry| {
            if query.is_empty() { return Vec::new(); }
            lexical_terms(&format!("{} {} {}", entry.title, entry.narrative, entry.outcome_excerpt))
        }).collect();
        let lexical = LexicalRanker::new(&prompt, &query, &documents);
        let explicitly_named: HashSet<_> = paths_in_text(&cue.user_prompt).collect();
        for (entry, terms) in eligible.into_iter().zip(documents) {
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
            let named = files
                .iter()
                .any(|path| path_matches(&explicitly_named, path))
                || entry
                    .coverage
                    .iter()
                    .any(|reference| path_matches(&explicitly_named, &path_key(&reference.path)))
                || (!explicitly_named.is_empty()
                    && [&entry.title, &entry.narrative, &entry.outcome_excerpt].iter()
                        .any(|text| paths_in_text(text).any(|path| path_matches(&explicitly_named, &path))));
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
    secondary: HashSet<&'a str>,
    isolated: HashSet<&'a str>,
}

impl<'a> LexicalRanker<'a> {
    fn new(prompt: &str, query: &'a [String], documents: &[Vec<String>]) -> Self {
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
            // A shared engineering phrase is more specific than one overlapping
            // two-character fragment. Keep IDF and normalize with the same weights.
            (term, if term.starts_with('#') { idf * 3.0 } else { idf })
        }).collect();
        let normalizer = query.iter().map(|term| {
            let weight = weights[term.as_str()];
            weight * weight
        }).sum::<f32>().sqrt().max(1.0);
        let text = prompt.trim().to_ascii_lowercase();
        let lead = query
            .iter()
            .map(String::as_str)
            .filter(|term| !is_generic_fragment(term) && text.starts_with(term))
            .max_by_key(|term| term.len());

        // When the user qualifies a common operation, e.g. "pip install",
        // prefer evidence matching the qualifier as well as the operation.
        // Do not discard distinct evidence when comparing several subjects.
        let mut secondary = HashSet::new();
        if let Some(subject) = lead.filter(|_| !has_multiple_subjects(&text)) {
            let alias = crate::recall_terms::subject_alias(&text, subject);
            for doc in documents {
                if doc.iter().any(|t| t == subject) {
                    for term in doc {
                        if term != subject && alias.as_ref() != Some(term) {
                            if let Some((&key, _)) = weights.get_key_value(term.as_str()) {
                                secondary.insert(key);
                            }
                        }
                    }
                }
            }
        }
        let isolated = isolated_bigrams(&text, query);
        Self {
            weights,
            normalizer,
            secondary,
            isolated,
        }
    }

    fn score(&self, document: &[String]) -> f32 {
        let mut anchored = self.weights.len() < 3;
        let mut matches = 0;
        let mut interior = false;
        let mut score = 0.0;
        for term in document {
            if let Some(weight) = self.weights.get(term.as_str()) {
                if !is_generic_fragment(term) {
                    matches += 1;
                    interior = self.isolated.contains(term.as_str());
                    anchored |= !self.secondary.contains(term.as_str());
                }
                score += weight;
            }
        }
        if !anchored || (matches == 1 && interior) {
            return 0.0;
        }
        score / self.normalizer
    }
}

fn has_multiple_subjects(text: &str) -> bool {
    [
        "和", "与", "或", "、", "以及", "对比", "分别", " and ", " or ", " vs ",
    ]
    .iter()
    .any(|word| text.contains(word))
}

// For a longer Chinese question a single interior bigram is usually too
// little evidence. Keep explicit subjects, standalone terms, question-first
// requests and clauses introduced by a delimiter or a temporal marker.
fn isolated_bigrams<'a>(prompt: &str, terms: &'a [String]) -> HashSet<&'a str> {
    if terms.len() < 5
        || [
            "如何", "怎么", "什么", "哪些", "谁", "请", "帮我", "是否", "能否", "需要",
        ]
        .iter()
        .any(|prefix| prompt.starts_with(prefix))
    {
        return HashSet::new();
    }
    let mut interior: HashSet<_> = terms
        .iter()
        .map(String::as_str)
        .filter(|t| t.len() == 6 && t.chars().all(|c| matches!(c, '一'..='鿿')))
        .collect();
    if interior.is_empty() {
        return interior;
    }
    // Verbs introducing the object of the request can precede its subject.
    let action = [
        "新建", "创建", "修改", "处理", "查看", "查找", "运行", "设置", "检查", "删除",
    ]
    .iter()
    .any(|v| prompt.starts_with(v));
    for (pos, (i, _)) in prompt.char_indices().enumerate() {
        let prefix = &prompt[..i];
        if pos < 2
            || (pos == 2 && action)
            || !prefix.ends_with(char::is_alphanumeric)
            || prefix.ends_with(['的', '前', '后', '时', '用', '与', '和', '对'])
        {
            if let Some(bigram) = prompt.get(i..i + 6) {
                interior.remove(bigram);
            }
        }
    }
    interior
}

fn is_generic_fragment(term: &str) -> bool {
    // Overlapping bigrams like “的默” and “默认” are not independent clues.
    term.starts_with('的')
        || term.ends_with(['的', '在'])
        || matches!(
            term,
            "一个"
                | "这个"
                | "那个"
                | "一些"
                | "一种"
                | "每个"
                | "多个"
                | "需要"
                | "可以"
                | "如何"
                | "什么"
                | "怎么"
                | "正确"
                | "默认"
                | "时间"
                | "日期"
                | "大小"
                | "数量"
                | "名称"
                | "地址"
        )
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

    fn find_topics(question: &str, facts: &[&str]) -> Vec<String> {
        let docs: Vec<_> = facts
            .iter()
            .map(|fact| {
                let mut item = entry(fact, fact);
                item.source = MemorySource::UserSaid;
                item.confidence = 0.6;
                item
            })
            .collect();
        let cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: question.into(),
            active_coverage: vec![],
        };
        let plan = plan_recall(&cue, &docs, &[], vec![], &RecallPolicy::default());
        plan.semantic.into_iter().map(|e| e.content).collect()
    }

    #[test]
    fn one_action_in_the_middle_is_insufficient_without_the_subject() {
        let docs = ["服务变更必须审核", "开发例会安排在周四", "新索引必须走审批"];
        assert!(find_topics("部门名称可以变更吗", &docs).is_empty());
        assert!(find_topics("假期怎么安排", &docs).is_empty());
        assert_eq!(find_topics("服务变更怎么审核", &docs), [docs[0]]);
        assert_eq!(find_topics("新建索引有什么要求", &docs), [docs[2]]);
    }

    #[test]
    fn qualified_queries_keep_alternatives_when_explicitly_requested() {
        let docs = ["支付超时是五秒", "退款超时是三分钟"];
        assert_eq!(find_topics("支付超时多久", &docs), [docs[0]]);
        assert_eq!(find_topics("支付和退款超时分别多久", &docs).len(), 2);
        let docs = ["静态资源统一命名", "图片资源走 CDN"];
        assert_eq!(find_topics("静态资源怎么发布", &docs).len(), 2);
    }

    fn episode(id: &str, text: &str) -> Episode {
        Episode {
            id: id.into(),
            workspace_id: "/w".into(),
            session_root_run_id: "r".into(),
            title: text.into(),
            narrative: String::new(),
            coverage: vec![],
            files_changed: vec![],
            outcome_excerpt: String::new(),
            created_at_ms: 0,
            revoked: false,
        }
    }

    #[test]
    fn an_explicit_path_can_be_in_the_narrative_without_a_file_edit() {
        let mut observation = episode("read", "review");
        observation.narrative = "检查了 `src/net.rs:42`".into();
        let other = episode("other", "只读 src/other.rs");
        let cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: "src/net.rs".into(),
            active_coverage: vec![],
        };
        let plan = plan_recall(
            &cue,
            &[],
            &[observation, other],
            vec![],
            &RecallPolicy::default(),
        );
        assert_eq!(plan.episodes.len(), 1);
        assert_eq!(plan.episodes[0].id, "read");
    }

    #[test]
    fn revoked_episodes_do_not_change_lexical_evidence_for_active_ones() {
        let mut revoked = episode("revoked", "登录接口要求重试");
        revoked.revoked = true;
        let live = episode("live", "接口要求重试");
        let cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: "登录接口要求重试".into(),
            active_coverage: vec![],
        };
        let plan = plan_recall(
            &cue,
            &[],
            &[live, revoked],
            vec![],
            &RecallPolicy::default(),
        );
        assert_eq!(plan.episodes.len(), 1);
        assert_eq!(plan.episodes[0].id, "live");
    }

    #[test]
    fn generic_fragments_alone_do_not_select_memories_or_episodes() {
        let policy = RecallPolicy::default();
        for (question, text) in [
            ("列车出发时间", "构建时间取自 git"),
            ("菜单默认选哪道菜", "连接的默认端口是 4848"),
            ("相机的默认光圈", "程序的默认语言是英语"),
            ("收件地址在哪里", "集群地址在配置中心"),
            ("找一个修车师傅", "每次只跑一个任务"),
            ("购买新的书包", "升级到新的协议"),
        ] {
            let mut doc = entry("id", text);
            doc.source = MemorySource::UserSaid;
            doc.confidence = 0.6;
            let episode = episode("ep", text);
            let cue = RecallCue {
                workspace_id: "/w".into(),
                user_prompt: question.into(),
                active_coverage: vec![],
            };
            let plan = plan_recall(&cue, &[doc], &[episode], vec![], &policy);
            assert!(plan.semantic.is_empty(), "{question} recalled {text}");
            assert!(
                plan.episodes.is_empty(),
                "{question} recalled episode {text}"
            );
        }
    }

    #[test]
    fn short_queries_and_independent_recall_signals_still_work() {
        let policy = RecallPolicy::default();
        let mut doc = entry("id", "快照时间按 UTC 记录");
        doc.source = MemorySource::UserSaid;
        let mut cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: String::new(),
            active_coverage: vec![],
        };
        for question in ["时间", "快照如何清理", "快照的时间是什么"] {
            cue.user_prompt = question.into();
            let plan = plan_recall(&cue, std::slice::from_ref(&doc), &[], vec![], &policy);
            assert_eq!(plan.semantic.len(), 1, "{question}");
        }
        cue.user_prompt = "列车出发时间".into();
        let graph = HashSet::from([doc.id.clone()]);
        let plan = plan_recall_with_graph(
            &cue,
            std::slice::from_ref(&doc),
            &[],
            vec![],
            &policy,
            &graph,
        );
        assert_eq!(plan.semantic.len(), 1);
        doc.source = MemorySource::UserConfirmed;
        assert_eq!(
            plan_recall(&cue, &[doc], &[], vec![], &policy)
                .semantic
                .len(),
            1
        );
    }

    #[test]
    fn an_engineering_phrase_outranks_an_unrelated_shared_fragment() {
        let mut docs = [
            entry("api", "第三方接口必须启用限流"),
            entry("build", "执行 pip install -r requirements.txt"),
        ];
        for item in &mut docs {
            item.source = MemorySource::UserSaid;
            item.confidence = 0.6;
            item.effective_weight = 0.6;
        }
        let cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: "项目如何安装第三方库？".into(),
            active_coverage: Vec::new(),
        };
        let plan = plan_recall(&cue, &docs, &[], vec![], &RecallPolicy::default());
        assert_eq!(plan.semantic.first().map(|e| e.id.as_str()), Some("build"));
        docs[1].revoked = true;
        let plan = plan_recall(&cue, &docs, &[], vec![], &RecallPolicy::default());
        assert!(plan.semantic.iter().all(|e| e.id != "build"));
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
