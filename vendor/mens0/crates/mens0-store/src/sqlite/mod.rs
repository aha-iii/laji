//! SQLite 门面：按表拆分 repo；**禁止** encode / belief / recall 计划。

mod defer_repo;
mod embedding_repo;
mod episode_repo;
mod graph_repo;
mod meta_repo;
mod procedural_repo;
mod reconsolidation_repo;
mod semantic_repo;
mod util;

use std::path::Path;
use std::sync::Mutex;

use mens0_contract::{
    CachedEmbedding, CommitSessionRequest, DeferredBelief, Episode, EpisodeSearch, MemoryError, MemoryProvenance, MemoryResult,
    MemorySource, RetainSemanticRequest, SemanticEntry, SkillHint, WorkspaceMeta, WriteOutcome,
};
use mens0_ports::MemoryRepository;
use rusqlite::Connection;

use crate::schema::{MIGRATION_001, MIGRATION_002, MIGRATION_003, MIGRATION_004, MIGRATION_005, MIGRATION_006};
use defer_repo::DeferRepo;
use embedding_repo::EmbeddingRepo;
use episode_repo::EpisodeRepo;
use meta_repo::MetaRepo;
use procedural_repo::ProceduralRepo;
use reconsolidation_repo::ReconsolidationRepo;
use semantic_repo::SemanticRepo;

/// 默认 [`MemoryRepository`]；单文件 SQLite，适合 embedded / 单租户。
pub struct SqliteMemoryStore {
    conn: Mutex<Connection>,
}

impl SqliteMemoryStore {
    pub fn open(path: &Path) -> MemoryResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| MemoryError(e.to_string()))?;
        }
        let conn = Connection::open(path).map_err(|e| MemoryError(e.to_string()))?;
        conn.execute_batch(MIGRATION_001)
            .map_err(|e| MemoryError(e.to_string()))?;
        if let Err(e) = conn.execute_batch(MIGRATION_002) {
            let msg = e.to_string();
            if !msg.contains("duplicate column") {
                return Err(MemoryError(msg));
            }
        }
        conn.execute_batch(MIGRATION_003)
            .map_err(|e| MemoryError(e.to_string()))?;
        conn.execute_batch(MIGRATION_004)
            .map_err(|e| MemoryError(e.to_string()))?;
        conn.execute_batch(MIGRATION_005)
            .map_err(|e| MemoryError(e.to_string()))?;
        conn.execute_batch(MIGRATION_006)
            .map_err(|e| MemoryError(e.to_string()))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn semantic(&self) -> SemanticRepo<'_> {
        SemanticRepo { conn: &self.conn }
    }

    fn episode(&self) -> EpisodeRepo<'_> {
        EpisodeRepo { conn: &self.conn }
    }

    fn procedural(&self) -> ProceduralRepo<'_> {
        ProceduralRepo { conn: &self.conn }
    }

    fn defer(&self) -> DeferRepo<'_> {
        DeferRepo { conn: &self.conn }
    }

    fn meta(&self) -> MetaRepo<'_> {
        MetaRepo { conn: &self.conn }
    }

    fn reconsolidation(&self) -> ReconsolidationRepo<'_> {
        ReconsolidationRepo { conn: &self.conn }
    }

    fn graph(&self) -> graph_repo::GraphRepo<'_> {
        graph_repo::GraphRepo { conn: &self.conn }
    }

    fn embedding(&self) -> EmbeddingRepo<'_> {
        EmbeddingRepo { conn: &self.conn }
    }
}

impl MemoryRepository for SqliteMemoryStore {
    fn list_semantic_active(&self, workspace_id: &str) -> MemoryResult<Vec<SemanticEntry>> {
        self.semantic().list_workspace(workspace_id)
    }

    fn get_semantic(&self, id: &str) -> MemoryResult<Option<SemanticEntry>> {
        self.semantic().get_by_id(id)
    }

    fn get_semantic_batch(&self, ids: &[String]) -> MemoryResult<Vec<SemanticEntry>> {
        self.semantic().get_batch(ids)
    }

    fn has_semantic_history(&self, workspace_id: &str) -> MemoryResult<bool> {
        self.semantic().has_history(workspace_id)
    }

    fn insert_semantic(
        &self,
        workspace_id: &str,
        content: &str,
        source: MemorySource,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        self.semantic()
            .insert(workspace_id, content, source, confidence)
    }

    fn retain_semantic(
        &self,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        self.semantic().retain(req, confidence)
    }

    fn revoke_semantic(&self, id: &str) -> MemoryResult<bool> {
        self.semantic().revoke(id)
    }

    fn replace_semantic(
        &self,
        old_id: &str,
        req: &RetainSemanticRequest,
        confidence: f32,
    ) -> MemoryResult<WriteOutcome> {
        self.semantic().replace(old_id, req, confidence)
    }

    fn touch_semantic_recalled(&self, entry_ids: &[String]) -> MemoryResult<()> {
        self.semantic().touch_recalled_ids(entry_ids)
    }

    fn update_semantic_entry(&self, entry: &SemanticEntry) -> MemoryResult<()> {
        self.semantic().update_entry(entry)
    }

    fn insert_episode(&self, req: &CommitSessionRequest) -> MemoryResult<String> {
        self.episode().insert(req)
    }

    fn commit_episode(
        &self,
        req: &CommitSessionRequest,
        digest: Option<(&str, f32)>,
        observed_at_ms: Option<i64>,
    ) -> MemoryResult<String> {
        self.episode().commit(req, digest, observed_at_ms)
    }

    fn list_episodes_active(&self, workspace_id: &str, limit: usize) -> MemoryResult<Vec<Episode>> {
        self.episode().list_active(workspace_id, limit)
    }

    fn search_current_episodes(
        &self,
        workspace_id: &str,
        search: &EpisodeSearch,
        limit: usize,
    ) -> MemoryResult<Vec<Episode>> {
        self.episode().search_current(workspace_id, search, limit)
    }

    fn get_current_episodes(&self, workspace_id: &str, ids: &[String]) -> MemoryResult<Vec<Episode>> {
        self.episode().get_current(workspace_id, ids)
    }

    fn insert_procedural_trace(
        &self,
        workspace_id: &str,
        skill_id: &str,
        run_id: Option<&str>,
        success: bool,
        context_hash: &str,
    ) -> MemoryResult<String> {
        self.procedural()
            .insert(workspace_id, skill_id, run_id, success, context_hash)
    }

    fn list_procedural_hints(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> MemoryResult<Vec<SkillHint>> {
        self.procedural().skill_hints(workspace_id, limit)
    }

    fn get_belief_defer(&self, defer_id: &str) -> MemoryResult<Option<DeferredBelief>> {
        self.defer().get(defer_id)
    }

    fn list_open_belief_defers(&self, workspace_id: &str) -> MemoryResult<Vec<DeferredBelief>> {
        self.defer().list_open(workspace_id)
    }

    fn mark_belief_defer_resolved(&self, defer_id: &str) -> MemoryResult<bool> {
        self.defer().mark_resolved(defer_id)
    }

    fn insert_belief_defer(
        &self,
        defer_id: &str,
        workspace_id: &str,
        candidate_content: &str,
        conflicts_with_id: Option<&str>,
        reason: &str,
        provenance: &MemoryProvenance,
    ) -> MemoryResult<String> {
        self.defer().insert(
            defer_id, workspace_id, candidate_content, conflicts_with_id, reason, provenance,
        )
    }

    fn accept_belief_defer(&self, defer_id: &str) -> MemoryResult<bool> {
        self.defer().accept(defer_id)
    }

    fn bump_session_counter(&self, workspace_id: &str) -> MemoryResult<()> {
        self.meta().bump_session_counter(workspace_id)
    }

    fn get_workspace_meta(&self, workspace_id: &str) -> MemoryResult<WorkspaceMeta> {
        self.meta().get(workspace_id)
    }

    fn set_last_extract_event_seq(&self, workspace_id: &str, seq: u64) -> MemoryResult<()> {
        self.meta().set_last_extract_event_seq(workspace_id, seq)
    }

    fn mark_consolidated(&self, workspace_id: &str, at_ms: i64) -> MemoryResult<()> {
        self.meta().mark_consolidated(workspace_id, at_ms)
    }

    fn list_tracked_workspace_ids(&self) -> MemoryResult<Vec<String>> {
        self.meta().list_workspace_ids()
    }

    fn insert_reconsolidation_event(
        &self,
        event_id: &str,
        workspace_id: &str,
        trigger: &str,
        recall_query: &str,
        ops_json: &str,
        created_at_ms: i64,
    ) -> MemoryResult<()> {
        self.reconsolidation().insert_event(
            event_id,
            workspace_id,
            trigger,
            recall_query,
            ops_json,
            created_at_ms,
        )
    }

    fn index_semantic_graph(
        &self,
        workspace_id: &str,
        semantic_id: &str,
        content: &str,
    ) -> MemoryResult<u32> {
        self.graph()
            .index_semantic(&workspace_id, semantic_id, content)
    }

    fn graph_expand_semantic_ids(
        &self,
        workspace_id: &str,
        query: &str,
        max_hops: u32,
    ) -> MemoryResult<Vec<String>> {
        self.graph()
            .semantic_ids_multihop(workspace_id, query, max_hops)
    }

    fn load_entry_embeddings(
        &self,
        model: &str,
        wanted: &[(String, String)],
    ) -> MemoryResult<Vec<CachedEmbedding>> {
        self.embedding().load(model, wanted)
    }

    fn save_entry_embeddings(&self, model: &str, rows: &[CachedEmbedding]) -> MemoryResult<()> {
        self.embedding().save(model, rows)
    }
}
