//! 对外引擎：类脑流水线唯一编排入口（gRPC / CLI / 后台 job 均经此层）。

use std::sync::Arc;

use mens0_config::MemorySection;
use mens0_contract::{
    CommitSessionRequest, IngestConversationReport, IngestConversationRequest, RecallCue,
    RecallPlan, RetainSemanticRequest, WriteOutcome,
};
use mens0_ports::{BeliefArbitrator, EmbeddingBackend, MemoryRepository};

use crate::belief::belief_from_config;
use crate::consolidate::{consolidate_all_due, consolidate_workspace, ConsolidateReport};
use crate::embedding::embedding_from_config;
use crate::format::format_inject_plan;
use crate::ingest::IngestPipeline;
use crate::recall_facade::RecallFacade;
use crate::reconsolidation_job::ReconsolidationJob;
use crate::session_pipeline::SessionPipeline;
use crate::write_pipeline::WritePipeline;

pub struct MemoryEngine {
    pub repo: Arc<dyn MemoryRepository>,
    pub config: MemorySection,
    belief: Arc<dyn BeliefArbitrator>,
    /// 惰性构造：**不能**在 `new()` 里建 `reqwest::blocking::Client`。
    ///
    /// `reqwest::blocking::Client` 内部自带一个 current-thread runtime，构造即起线程、
    /// drop 时在自己的 `Drop` 里 join 它。而 `MemoryEngine::new` 被 `boot_host`
    /// （async 上下文）直接调用——在 async worker 上 drop 一个 runtime 会触发
    /// tokio 1.53 起的硬 panic：`Cannot drop a runtime in a context where blocking is
    /// not allowed`，整个引擎启动即崩（`laji serve` / `laji ping` 全挂）。
    ///
    /// 改成首次真正需要 HTTP extract 时才建，并缓存；`OnceLock` 的 `&T` 借用让
    /// `IngestPipeline` 的签名不用改。
    http_client: std::sync::OnceLock<reqwest::blocking::Client>,
    /// 可选语义重排后端；`None` = 纯词法（默认）。构造本身不发请求。
    embedder: Option<Arc<dyn EmbeddingBackend>>,
}

impl MemoryEngine {
    pub fn new(repo: Arc<dyn MemoryRepository>, config: MemorySection) -> Self {
        let belief = belief_from_config(&config.belief_mode, &config.belief_arbitrate_url);
        let embedder = embedding_from_config(&config);
        Self {
            repo,
            config,
            belief,
            http_client: std::sync::OnceLock::new(),
            embedder,
        }
    }

    /// 首次使用时才建 blocking client（见字段注释：构造时机在 async 上下文里是有害的）。
    fn http_client(&self) -> &reqwest::blocking::Client {
        self.http_client.get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_default()
        })
    }

    /// 列出当前 workspace 已挂起、等待裁决的候选事实（CLI / UI 的「待裁决」入口）。
    pub fn list_deferred_beliefs(
        &self,
        workspace_id: &str,
    ) -> mens0_contract::MemoryResult<Vec<mens0_contract::DeferredBelief>> {
        self.repo.list_open_belief_defers(workspace_id)
    }

    /// Apply a user decision once. Accept writes the fact and resolves the queue item atomically.
    pub fn resolve_deferred_belief(
        &self,
        defer_id: &str,
        resolution: mens0_contract::DeferResolution,
    ) -> mens0_contract::MemoryResult<bool> {
        match resolution {
            mens0_contract::DeferResolution::Accept => self.repo.accept_belief_defer(defer_id),
            mens0_contract::DeferResolution::Dismiss => self.repo.mark_belief_defer_resolved(defer_id),
        }
    }

    pub fn ingest_conversation(
        &self,
        req: &IngestConversationRequest,
    ) -> mens0_contract::MemoryResult<IngestConversationReport> {
        IngestPipeline {
            repo: &*self.repo,
            config: &self.config,
            belief: &*self.belief,
            http_client: self.http_client(),
        }
        .ingest_conversation(req)
    }

    pub fn retain_semantic(
        &self,
        req: &RetainSemanticRequest,
    ) -> mens0_contract::MemoryResult<WriteOutcome> {
        WritePipeline {
            repo: &*self.repo,
            encode: self.config.encode_policy(),
            belief: &*self.belief,
        }
        .retain_semantic(req)
    }

    pub fn replace_semantic(
        &self,
        old_id: &str,
        req: &RetainSemanticRequest,
    ) -> mens0_contract::MemoryResult<WriteOutcome> {
        WritePipeline {
            repo: &*self.repo,
            encode: self.config.encode_policy(),
            belief: &*self.belief,
        }
        .replace_semantic(old_id, req)
    }

    pub fn commit_session(
        &self,
        req: &CommitSessionRequest,
    ) -> mens0_contract::MemoryResult<String> {
        self.commit_session_at(req, None)
    }

    pub fn commit_session_at(
        &self,
        req: &CommitSessionRequest,
        observed_at_ms: Option<i64>,
    ) -> mens0_contract::MemoryResult<String> {
        SessionPipeline {
            repo: &*self.repo,
            encode: self.config.encode_policy(),
        }
        .commit_session(req, observed_at_ms)
    }

    pub fn recall(&self, cue: &RecallCue) -> mens0_contract::MemoryResult<RecallPlan> {
        self.recall_with_policy(cue, self.config.recall_policy())
    }

    pub fn recall_with_policy(
        &self,
        cue: &RecallCue,
        recall: mens0_core::RecallPolicy,
    ) -> mens0_contract::MemoryResult<RecallPlan> {
        RecallFacade {
            repo: &*self.repo,
            recall,
            reconsolidation: ReconsolidationJob {
                on_recall: self.config.reconsolidation_on_recall,
            },
            embedder: self.embedder.as_deref(),
            embedding_pool: self.config.recall_embedding_pool as usize,
        }
        .recall(cue)
    }

    pub fn record_procedural(
        &self,
        workspace_id: &str,
        skill_id: &str,
        run_id: Option<&str>,
        success: bool,
        context_hash: &str,
    ) -> mens0_contract::MemoryResult<String> {
        self.repo
            .insert_procedural_trace(workspace_id, skill_id, run_id, success, context_hash)
    }

    pub fn revoke_semantic(&self, id: &str) -> mens0_contract::MemoryResult<bool> {
        self.repo.revoke_semantic(id)
    }

    pub fn consolidate_workspace(
        &self,
        workspace_id: &str,
    ) -> mens0_contract::MemoryResult<ConsolidateReport> {
        consolidate_workspace(&*self.repo, workspace_id, &self.config, now_ms())
    }

    pub fn consolidate_all_due(
        &self,
    ) -> mens0_contract::MemoryResult<Vec<(String, ConsolidateReport)>> {
        consolidate_all_due(&*self.repo, &self.config, now_ms())
    }

    pub fn format_recall_for_context(&self, plan: &RecallPlan, max_chars: usize) -> Option<String> {
        format_inject_plan(plan, max_chars)
    }

    /// Recall + 双通路 inject 格式化（Laji L0 对齐 mens0）。
    pub fn recall_formatted(
        &self,
        cue: &RecallCue,
        max_chars: usize,
    ) -> mens0_contract::MemoryResult<Option<String>> {
        let plan = self.recall(cue)?;
        Ok(format_inject_plan(&plan, max_chars))
    }
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
