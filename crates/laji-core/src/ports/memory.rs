//! **Port**：结构化记忆持久化（Memory V2）。

use std::path::Path;

use crate::domain::memory_entry::{
    MemoryEntry, MemoryIngestReport, MemoryWriteOutcome, MemoryWriteRequest,
};
use crate::domain::message::ChatMessage;
use crate::domain::session_episode::SessionEpisodeCommit;
use crate::error::AgentResult;

/// 记忆存储；SQLite 默认实现见 `laji-store`。
/// 一条挂起待裁决的候选事实（belief defer 队列）。
///
/// 产生：Run 终态/写入时仲裁器判不了 —— 新内容与既有条目「范围相近但无法确定」，
/// 既不能自动强化也不能自动取代，于是挂起等裁决。
/// 消费：设置页「待裁决」与 CLI `laji memory defers` / `resolve`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeferredMemory {
    pub id: String,
    pub workspace_id: String,
    /// 候选正文（单行）。
    pub candidate_content: String,
    /// 与哪条既有条目相似（采纳时取代它）；`None` = 当时没定位到具体条目。
    pub conflicts_with_id: Option<String>,
    /// 仲裁器给出的可读理由（回答「为什么没自动记住」）。
    pub reason: String,
    pub created_at_ms: i64,
}

/// 裁决结果：采纳候选，或维持既有条目。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeferDecision {
    /// 采纳：写入语义层；有冲突条目时先取代它。
    Accept,
    /// 维持既有条目：候选丢弃。
    Dismiss,
}

pub trait MemoryStore: Send + Sync {
    /// 挂起待裁决的候选事实，按创建时间升序。
    ///
    /// 默认空 vec：没有 defer 队列的后端（legacy `state.db` 实现）语义上就是「没有挂起项」，
    /// 调用方无需为后端差异分支。
    fn list_deferred(&self, _workspace_id: &str) -> AgentResult<Vec<DeferredMemory>> {
        Ok(Vec::new())
    }

    /// 裁决一条挂起项；`false` = 该 id 不存在、已裁决过，或该后端不支持（默认）。
    fn resolve_deferred(&self, _id: &str, _decision: DeferDecision) -> AgentResult<bool> {
        Ok(false)
    }

    fn resolve_deferred_in_workspace(
        &self,
        workspace_id: &str,
        id: &str,
        decision: DeferDecision,
    ) -> AgentResult<bool> {
        if self.list_deferred(workspace_id)?.iter()
            .any(|entry| entry.workspace_id == workspace_id && entry.id == id)
        {
            self.resolve_deferred(id, decision)
        } else {
            Ok(false)
        }
    }

    /// 列出未撤销条目；`workspace_id` 为 canonical workspace 或 [`GLOBAL_WORKSPACE_ID`](crate::GLOBAL_WORKSPACE_ID)。
    fn list_active(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>>;

    /// 列出全局 + 项目记忆（去重 content，项目优先）。
    fn list_for_workspace(&self, workspace_id: &str) -> AgentResult<Vec<MemoryEntry>>;

    fn get(&self, id: &str) -> AgentResult<Option<MemoryEntry>>;

    fn get_recalled_facts(&self, ids: &[String]) -> AgentResult<Vec<MemoryEntry>> {
        let mut entries = Vec::new();
        for id in ids {
            if let Some(entry) = self.get(id)? {
                entries.push(entry);
            }
        }
        Ok(entries)
    }

    /// Current rendered episode sections used to revalidate inherited context.
    fn get_recalled_episodes(
        &self,
        _workspace_id: &str,
        _ids: &[String],
    ) -> AgentResult<Vec<String>> {
        Ok(Vec::new())
    }

    fn write(&self, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome>;

    fn revoke(&self, id: &str) -> AgentResult<bool>;

    fn revoke_in_workspace(&self, workspace_id: &str, id: &str) -> AgentResult<bool> {
        if self.get(id)?.is_some_and(|entry| !entry.revoked && entry.workspace_id == workspace_id) {
            self.revoke(id)
        } else {
            Ok(false)
        }
    }

    /// 更正：`new_entry.supersedes = old_id`，旧条目保留链。
    fn supersede(&self, old_id: &str, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome>;

    /// 从 legacy `memory.md` 导入为 `UserConfirmed`；返回导入条数。
    fn import_markdown_file(&self, workspace_id: &str, path: &Path) -> AgentResult<u32>;

    /// 导出 human-readable markdown（单向视图）。
    fn export_markdown(&self, workspace_id: &str, path: &Path) -> AgentResult<()>;

    /// 导入 legacy markdown（若 DB 空）并刷新导出视图。
    fn sync_workspace(&self, workspace_id: &str, markdown_path: &Path) -> AgentResult<()> {
        let _ = self.import_markdown_file(workspace_id, markdown_path)?;
        self.export_markdown(workspace_id, markdown_path)
    }

    /// BM25-lite recall：workspace + global 条目按 query 相关性排序。
    fn recall_for_workspace(
        &self,
        workspace_id: &str,
        query: &str,
        top_k: usize,
        min_score: f32,
    ) -> AgentResult<Vec<MemoryEntry>> {
        let _ = (workspace_id, query, top_k, min_score);
        Ok(Vec::new())
    }

    /// 重建 workspace 的 memory_index（import 后或 consolidate 后）。
    fn reindex_workspace(&self, workspace_id: &str) -> AgentResult<u32> {
        let _ = workspace_id;
        Ok(0)
    }

    fn last_extracted_event_seq(&self, workspace_id: &str) -> AgentResult<u64> {
        let _ = workspace_id;
        Ok(0)
    }

    fn set_last_extracted_event_seq(&self, workspace_id: &str, seq: u64) -> AgentResult<()> {
        let _ = (workspace_id, seq);
        Ok(())
    }

    /// 返回 `(last_consolidate_ms, sessions_since_consolidate)`。
    fn consolidate_meta(&self, workspace_id: &str) -> AgentResult<(i64, u32)> {
        let _ = workspace_id;
        Ok((0, 0))
    }

    fn mark_consolidated(&self, workspace_id: &str) -> AgentResult<()> {
        let _ = workspace_id;
        Ok(())
    }

    fn bump_consolidate_session_counter(&self, workspace_id: &str) -> AgentResult<u32> {
        let _ = workspace_id;
        Ok(0)
    }

    /// mens0 等后端：Run 终态提交情景 + 可选 digest；返回 `true` 表示已处理（跳过 legacy digest 写）。
    fn commit_session_episode(&self, req: &SessionEpisodeCommit) -> AgentResult<bool> {
        let _ = req;
        Ok(false)
    }

    /// mens0 核 conversation extract；`None` 表示走 legacy `extract_candidates`。
    fn ingest_conversation(
        &self,
        workspace_id: &str,
        run_id: &str,
        messages: &[ChatMessage],
        skip_if_remember_tool: bool,
    ) -> AgentResult<Option<MemoryIngestReport>> {
        let _ = (workspace_id, run_id, messages, skip_if_remember_tool);
        Ok(None)
    }

    /// True when this store formats each injected fact with its stable ID.
    fn has_identified_recall(&self) -> bool {
        false
    }

    /// Recall using file and line coverage as an additional signal.
    fn format_recall_with_coverage(
        &self,
        workspace_id: &str,
        user_prompt: &str,
        max_chars: usize,
        _coverage: &[crate::SessionCoverageRef],
    ) -> AgentResult<Option<String>> {
        self.format_recall_inject(workspace_id, user_prompt, max_chars)
    }

    /// mens0 双通路 inject（semantic + episodic + skill hints）；默认 None → 走 legacy plan_injection。
    fn format_recall_inject(
        &self,
        workspace_id: &str,
        user_prompt: &str,
        max_chars: usize,
    ) -> AgentResult<Option<String>> {
        let _ = (workspace_id, user_prompt, max_chars);
        Ok(None)
    }
}
