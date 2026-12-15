//! 提取编排：加载候选 → `plan_recall` → 可选 embedding 重排 → touch → 可选再巩固。
//!
//! 重排**只改变非 pinned 的语义条目**：pinned（用户确认且过置信阈）在任何情况下都
//! 保留，也不参与向量打分——它们的存在理由是「用户说了要记」，不是「跟这次 query 相关」。
//!
//! 向量是**两级缓存**：`entry_embeddings` 表（跨进程、按 `content_hash` 失效）在外，
//! `HttpEmbeddingBackend` 的进程内哈希表在内。稳态下一次召回只 embed 那条 query。

use std::collections::{HashMap, HashSet};

use mens0_contract::{
    CachedEmbedding, MemoryError, MemoryResult, RecallCue, RecallPlan, SemanticEntry,
};
use mens0_core::{content_hash, cosine, episode_search, plan_recall_with_graph, RecallPolicy};
use mens0_ports::{EmbeddingBackend, MemoryRepository};

use crate::reconsolidation_job::ReconsolidationJob;

pub struct RecallFacade<'a> {
    pub repo: &'a dyn MemoryRepository,
    pub recall: RecallPolicy,
    pub reconsolidation: ReconsolidationJob,
    /// 语义重排后端；`None` = 纯词法（与引入本模块前行为一致）。
    pub embedder: Option<&'a dyn EmbeddingBackend>,
    /// 送进重排的词法候选池大小（内部按 ≥ `recall.top_k_semantic` 兜底）。
    pub embedding_pool: usize,
}

impl RecallFacade<'_> {
    pub fn recall(&self, cue: &RecallCue) -> MemoryResult<RecallPlan> {
        let semantic = self.repo.list_semantic_active(&cue.workspace_id)?;
        let graph_ids = if self.recall.graph_recall_hops > 0 {
            self.repo.graph_expand_semantic_ids(
                &cue.workspace_id, &cue.user_prompt, self.recall.graph_recall_hops,
            )?.into_iter().collect()
        } else {
            HashSet::new()
        };
        let episodes = if self.recall.top_k_episode == 0 {
            Vec::new()
        } else {
            self.repo.search_current_episodes(
                &cue.workspace_id,
                &episode_search(cue),
                self.recall.top_k_episode.saturating_mul(16).max(32),
            )?
        };
        let hints = self.repo.list_procedural_hints(&cue.workspace_id, 5)?;
        let plan = plan_recall_with_graph(cue, &semantic, &episodes, hints, &self.recall, &graph_ids);
        let plan = match self.embedder {
            Some(backend) => match self.rerank(cue, &plan, &semantic, &graph_ids, backend) {
                Ok(reranked) => reranked,
                Err(e) => {
                    tracing::warn!(error = %e.0, "embedding rerank failed; keeping lexical recall");
                    plan
                }
            },
            None => plan,
        };
        let ids: Vec<String> = plan.semantic.iter().map(|e| e.id.clone()).collect();
        self.repo.touch_semantic_recalled(&ids)?;
        if self.reconsolidation.on_recall {
            self.reconsolidation
                .apply_after_recall(self.repo, cue, &plan)?;
        }
        Ok(plan)
    }

    /// Keep remote embedding requests within the lexical pool. Search other
    /// already-cached vectors locally, even when their entries share no words
    /// with the query and did not survive lexical candidate selection.
    fn rerank(
        &self,
        cue: &RecallCue,
        base: &RecallPlan,
        semantic: &[SemanticEntry],
        graph_ids: &HashSet<String>,
        backend: &dyn EmbeddingBackend,
    ) -> MemoryResult<RecallPlan> {
        let mut wide = self.recall.clone();
        wide.top_k_semantic = self.embedding_pool.max(self.recall.top_k_semantic);
        wide.min_score = 0.0;
        let pool = plan_recall_with_graph(cue, semantic, &[], Vec::new(), &wide, graph_ids);
        let pinned: Vec<_> = base.semantic.iter().take(20)
            .take_while(|entry| is_pinned(entry, &self.recall))
            .cloned().collect();
        let pinned_ids: HashSet<_> = pinned.iter().map(|entry| entry.id.as_str()).collect();
        let candidates: Vec<_> = pool.semantic.iter()
            .filter(|entry| !pinned_ids.contains(entry.id.as_str()))
            .collect();
        if candidates.is_empty() || self.recall.top_k_semantic == 0 {
            return Ok(base.clone());
        }

        let model = backend.model();
        let mut by_id = self.cached_vectors(model, &candidates);
        let missing: Vec<_> = candidates.iter().copied()
            .filter(|entry| !by_id.contains_key(&entry.id))
            .collect();
        let mut to_embed = Vec::with_capacity(missing.len() + 1);
        to_embed.push(cue.user_prompt.clone());
        to_embed.extend(missing.iter().map(|entry| entry.content.clone()));

        let vecs = backend.embed(&to_embed)?;
        if vecs.len() != to_embed.len() {
            return Err(MemoryError(format!(
                "embedding backend returned {} vectors for {} inputs",
                vecs.len(),
                to_embed.len()
            )));
        }
        let query = &vecs[0];
        if query.is_empty() || query.iter().any(|value| !value.is_finite()) {
            return Err(MemoryError("embedding backend returned an invalid query vector".into()));
        }

        let mut dirty = Vec::with_capacity(missing.len());
        for (entry, vector) in missing.into_iter().zip(&vecs[1..]) {
            if vector.len() == query.len() && vector.iter().all(|value| value.is_finite()) {
                dirty.push(CachedEmbedding::new(entry.id.clone(), content_hash(&entry.content), vector.clone()));
                by_id.insert(entry.id.clone(), vector.clone());
            }
        }
        if let Err(error) = self.repo.save_entry_embeddings(model, &dirty) {
            tracing::warn!(error = %error.0, "save entry embeddings failed");
        }

        let lexical_rank: HashMap<_, _> = base.semantic.iter()
            .filter(|entry| !pinned_ids.contains(entry.id.as_str()))
            .enumerate()
            .map(|(rank, entry)| (entry.id.as_str(), rank))
            .collect();
        let score = |entry: &SemanticEntry, vector: Option<&Vec<f32>>| {
            let similarity = vector
                .filter(|vector| vector.len() == query.len())
                .map_or(0.0, |vector| cosine(query, vector).max(0.0));
            let lexical = lexical_rank.get(entry.id.as_str());
            if lexical.is_none() && similarity < 0.2 {
                return None;
            }
            Some(similarity + lexical.map_or(0.0, |rank| 0.40 / (rank + 1) as f32))
        };
        let mut ranked: Vec<_> = candidates.iter().filter_map(|&entry| {
            score(entry, by_id.get(&entry.id)).map(|rank| (rank, entry))
        }).collect();
        let shortlist: HashSet<_> = candidates.iter().map(|entry| entry.id.as_str()).collect();
        let remaining: Vec<_> = semantic.iter().filter(|entry| {
            !entry.revoked && entry.effective_weight >= self.recall.min_effective_weight
                && !pinned_ids.contains(entry.id.as_str()) && !shortlist.contains(entry.id.as_str())
        }).collect();
        let top_k = self.recall.top_k_semantic;
        for batch in remaining.chunks(128) {
            let vectors = self.cached_vectors(model, batch);
            ranked.extend(batch.iter().filter_map(|&entry| {
                score(entry, vectors.get(&entry.id)).map(|rank| (rank, entry))
            }));
            ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
            ranked.truncate(top_k);
        }
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut out = base.clone();
        out.semantic = pinned;
        out.semantic.extend(ranked.into_iter().take(top_k).map(|(_, entry)| entry.clone()));
        Ok(out)
    }

    /// 读库内向量；读失败降级为「全部重算」，绝不让缓存故障拖垮召回。
    fn cached_vectors(
        &self,
        model: &str,
        candidates: &[&SemanticEntry],
    ) -> HashMap<String, Vec<f32>> {
        let wanted: Vec<(String, String)> = candidates
            .iter()
            .map(|e| (e.id.clone(), content_hash(&e.content)))
            .collect();
        match self.repo.load_entry_embeddings(model, &wanted) {
            Ok(rows) => rows.into_iter().map(|c| (c.entry_id, c.vec)).collect(),
            Err(e) => {
                tracing::warn!(error = %e.0, "load entry embeddings failed; recomputing");
                HashMap::new()
            }
        }
    }
}

/// 与 `plan_recall` 的 pinned 判定保持一致：用户确认/工具结果且过置信阈、权重够。
///
/// 两处口径必须同步——否则重排会悄悄丢掉「用户明确要求记住」的条目。
fn is_pinned(e: &SemanticEntry, policy: &RecallPolicy) -> bool {
    e.source
        .is_verified(e.confidence, policy.verified_threshold)
        && e.effective_weight >= policy.min_effective_weight
}
