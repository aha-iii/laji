//! 持久化 Port：仅 CRUD / 查询，不含 encode、belief、recall 计划算法。

use mens0_contract::{
    CachedEmbedding, CommitSessionRequest, DeferredBelief, Episode, EpisodeSearch, MemoryResult, MemorySource,
    MemoryProvenance, RetainSemanticRequest, SemanticEntry, SkillHint, WorkspaceMeta, WriteOutcome,
};

/// 记忆仓库；编排见 `mens0-service::MemoryEngine`。
pub trait MemoryRepository: Send + Sync {
    // --- semantic ---
    fn list_semantic_active(&self, workspace_id: &str) -> MemoryResult<Vec<SemanticEntry>>;
    fn get_semantic(&self, id: &str) -> MemoryResult<Option<SemanticEntry>>;
    fn get_semantic_batch(&self, ids: &[String]) -> MemoryResult<Vec<SemanticEntry>>;
    fn has_semantic_history(&self, workspace_id: &str) -> MemoryResult<bool>;
    fn insert_semantic(
        &self,
        workspace_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome>;
    fn retain_semantic(
        &self,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome>;
    fn revoke_semantic(&self, id: &str) -> MemoryResult<bool>;
    fn replace_semantic(
        &self,
        old_id: &str,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome>;
    fn touch_semantic_recalled(&self, entry_ids: &[String]) -> MemoryResult<()>;
    fn update_semantic_entry(&self, entry: &SemanticEntry) -> MemoryResult<()>;

    // --- episodic ---
    fn insert_episode(&self, req: &CommitSessionRequest) -> MemoryResult<String>;
    /// Upsert the session snapshot and count its first commit in one transaction.
    fn commit_episode(
        &self,
        req: &CommitSessionRequest,
        digest: Option<(&str, f32)>,
        observed_at_ms: Option<i64>,
    ) -> MemoryResult<String>;
    fn list_episodes_active(&self, workspace_id: &str, limit: usize) -> MemoryResult<Vec<Episode>>;
    fn search_current_episodes(
        &self,
        workspace_id: &str,
        search: &EpisodeSearch,
        limit: usize,
    ) -> MemoryResult<Vec<Episode>>;
    fn get_current_episodes(&self, workspace_id: &str, ids: &[String]) -> MemoryResult<Vec<Episode>>;

    // --- procedural ---
    fn insert_procedural_trace(
        &self,
        workspace_id: &str,
        skill_id: &str,
        run_id: Option<&str>,
        success: bool,
        context_hash: &str,
    ) -> MemoryResult<String>;
    fn list_procedural_hints(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> MemoryResult<Vec<SkillHint>>;

    // --- belief defer ---
    fn insert_belief_defer(
        &self,
        defer_id: &str,
        workspace_id: &str,
        candidate_content: &str,
        conflicts_with_id: Option<&str>,
        reason: &str,
        provenance: &MemoryProvenance,
    ) -> MemoryResult<String>;
    /// 单条挂起项（含已裁决的：裁决时要拿候选正文与冲突目标）；`None` = 不存在。
    fn get_belief_defer(&self, defer_id: &str) -> MemoryResult<Option<DeferredBelief>>;
    /// 尚未裁决的挂起项，按创建时间升序（先来先裁决，调用方与 UI 顺序都稳定）。
    fn list_open_belief_defers(&self, workspace_id: &str) -> MemoryResult<Vec<DeferredBelief>>;
    /// 标记已裁决；`false` = 没这条或已裁决过（`resolved = 0` 条件保证幂等）。
    fn mark_belief_defer_resolved(&self, defer_id: &str) -> MemoryResult<bool>;

    fn accept_belief_defer(&self, defer_id: &str) -> MemoryResult<bool>;

    // --- workspace meta / consolidate ---
    fn bump_session_counter(&self, workspace_id: &str) -> MemoryResult<()>;
    fn get_workspace_meta(&self, workspace_id: &str) -> MemoryResult<WorkspaceMeta>;
    fn set_last_extract_event_seq(&self, workspace_id: &str, seq: u64) -> MemoryResult<()>;
    fn mark_consolidated(&self, workspace_id: &str, at_ms: i64) -> MemoryResult<()>;
    fn list_tracked_workspace_ids(&self) -> MemoryResult<Vec<String>>;

    // --- reconsolidation audit ---
    fn insert_reconsolidation_event(
        &self,
        event_id: &str,
        workspace_id: &str,
        trigger: &str,
        recall_query: &str,
        ops_json: &str,
        created_at_ms: i64,
    ) -> MemoryResult<()>;

    /// 为 semantic 内容建实体共现图（path/topic 规则）。
    fn index_semantic_graph(
        &self,
        workspace_id: &str,
        semantic_id: &str,
        content: &str,
    ) -> MemoryResult<u32> {
        let _ = (workspace_id, semantic_id, content);
        Ok(0)
    }

    /// query 命中 seed 实体后 BFS 多跳，返回关联 semantic id。
    fn graph_expand_semantic_ids(
        &self,
        workspace_id: &str,
        query: &str,
        max_hops: u32,
    ) -> MemoryResult<Vec<String>> {
        let _ = (workspace_id, query, max_hops);
        Ok(Vec::new())
    }

    /// 取已缓存的条目向量。
    ///
    /// `wanted` 是 `(entry_id, 当前正文哈希)`；实现只返回哈希与表内一致的条目
    /// ——正文被改写、被再巩固修订都自然 miss，不需要任何显式失效调用。
    /// 默认返回空（不缓存），调用方行为退化为「每次现算」。
    fn load_entry_embeddings(
        &self,
        model: &str,
        wanted: &[(String, String)],
    ) -> MemoryResult<Vec<CachedEmbedding>> {
        let _ = (model, wanted);
        Ok(Vec::new())
    }

    /// 回写条目向量（按 `entry_id` upsert）。默认丢弃。
    fn save_entry_embeddings(&self, model: &str, rows: &[CachedEmbedding]) -> MemoryResult<()> {
        let _ = (model, rows);
        Ok(())
    }
}
