use serde::{Deserialize, Serialize};

use crate::domain::message::ChatMessage;
use crate::domain::run::{RunRecord, RunStatus, StoredRunEvent, TodoItem};
use crate::error::AgentResult;
use crate::ports::checkpoint::FileBaseline;
use crate::ports::model::{ModelConfig, TokenUsage};
use crate::ports::policy::{ApprovalMode, SandboxPolicy};

/// 一次模型调用的用量（`usage` 表一行）。由 Loop 在收到 `ModelChunk::Done` 后写入；
/// 对话压缩的摘要调用也各占一行。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageRecord {
    pub run_id: String,
    /// `ModelConfig.profile`；直连请求为空串。
    pub profile: String,
    pub provider: String,
    pub model_id: String,
    pub input_tokens: u32,
    pub output_tokens: u32,
    /// 已包含在 `input_tokens` 内的 prompt cache 命中部分。
    pub cache_read_tokens: u32,
    /// `None` for records created before usage metadata was available.
    #[serde(default)]
    pub cache_read_reported: Option<bool>,
    #[serde(default)]
    pub input_estimated: Option<bool>,
    /// `agent`, `query_refinement`, `compaction`, or `session_title`. Older rows have no value.
    #[serde(default)]
    pub call_kind: Option<String>,
    /// 微美元（1 USD = 1_000_000）；型号无价格时 0。
    pub cost_usd_micros: u64,
    /// 响应来自本地响应缓存（token 与成本均为 0）。
    pub cached: bool,
    /// Unix ms。
    pub ts_ms: i64,
}

impl UsageRecord {
    pub fn for_model_call(
        run_id: &str,
        model: &ModelConfig,
        usage: &TokenUsage,
        cost: u64,
        call_kind: &str,
    ) -> Self {
        Self {
            run_id: run_id.to_string(),
            profile: model.profile.clone(),
            provider: model.provider.clone(),
            model_id: model.model_id.clone(),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_read_reported: Some(usage.cache_read_reported || usage.cache_read_tokens > 0),
            input_estimated: Some(usage.estimated),
            call_kind: Some(call_kind.into()),
            cost_usd_micros: cost,
            cached: usage.cached,
            ts_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        }
    }
}

/// `GetUsage` 的分组维度；与 protobuf `UsageGroupBy` 数值对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum UsageGroupBy {
    /// UTC 日期 `YYYY-MM-DD`。
    #[default]
    Day = 1,
    /// `provider/model_id`。
    Model = 2,
    /// run_id。
    Run = 3,
}

impl UsageGroupBy {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Day),
            2 => Some(Self::Model),
            3 => Some(Self::Run),
            _ => None,
        }
    }
}

/// 用量查询条件；`None` = 不过滤。
#[derive(Debug, Clone, Default)]
pub struct UsageQuery {
    /// canonical workspace 路径（与 `runs.workspace_root` 精确匹配）。
    pub workspace_root: Option<String>,
    /// 闭区间 `[since_ms, until_ms]`。
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub group_by: UsageGroupBy,
}

/// 聚合后的一行；字段语义见 protobuf `UsageRow`。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsageRow {
    pub key: String,
    /// 组内出现的 profile，多个时按字典序逗号连接。
    pub profile: String,
    pub provider: String,
    pub model_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cost_usd_micros: u64,
    pub calls: u32,
    pub cached_calls: u32,
    pub runs: u32,
    pub first_ts_ms: i64,
    pub last_ts_ms: i64,
}

/// **Port**：Run / Event / Message 持久化。SQLite 为默认 impl；Cloud 可换 PG。
pub trait SessionStore: Send + Sync {
    /// 应用 `migrations/` 中的 DDL；daemon 启动时调用一次。
    fn migrate(&self) -> AgentResult<()>;
    fn create_run(&self, run: &RunRecord) -> AgentResult<()>;

    /// 分叉会话：复制整条会话到新 id（runs / run_events / run_messages），返回新会话根。
    /// 不支持复制的实现保持默认报错，调用方据此退回「只带上下文」的老分叉。
    fn fork_session(
        &self,
        _anchor_run_id: &str,
        _target_workspace_root: Option<&str>,
    ) -> AgentResult<String> {
        Err(crate::AgentError::Other(
            "fork_session is not supported by this store".to_string(),
        ))
    }
    fn update_run_status(&self, run_id: &str, status: RunStatus) -> AgentResult<()>;
    /// 覆盖 `runs.todos_json`（整份替换）。
    fn update_run_todos(&self, run_id: &str, todos: &[TodoItem]) -> AgentResult<()>;
    /// 覆盖 `runs.model_json`：模型回退后记录实际使用的模型，`RunSummary.model` 据此回传。
    fn update_run_model(&self, run_id: &str, model: &ModelConfig) -> AgentResult<()>;
    /// 覆盖 `runs.approval_mode`：UI 的 SetRunPolicy 在同一 Run 内切模式时使用。
    fn update_run_approval_mode(&self, run_id: &str, mode: ApprovalMode) -> AgentResult<()>;

    /// 运行中热切换（`SetRunPolicy`）：同时覆盖审批模式与沙箱范围。
    ///
    /// 默认实现只落审批模式，沙箱交给后端自己的存储 —— 这样不持久化沙箱的
    /// 测试后端不必为了新接口补实现；`SqliteStore` 覆盖本方法。
    fn update_run_policy(
        &self,
        run_id: &str,
        mode: ApprovalMode,
        _sandbox: SandboxPolicy,
    ) -> AgentResult<()> {
        self.update_run_approval_mode(run_id, mode)
    }
    /// 覆盖 `runs.user_prompt`：排队中的 Run 被 UI 改了提示词，尚未开始执行。
    fn update_run_prompt(&self, run_id: &str, prompt: &str) -> AgentResult<()>;
    fn get_run(&self, run_id: &str) -> AgentResult<RunRecord>;
    /// 按 `created_at_ms` 降序；`include_subagents = false` 时只返回 `RunKind::Root`。
    fn list_runs(&self, limit: u32, include_subagents: bool) -> AgentResult<Vec<RunRecord>>;
    /// 以「会话」为分页单位：**每个工作区**各取最新 `session_limit` 个会话
    /// （`parent_run_id` 为空的根 run）以及它们的全部轮次，按 `created_at_ms` 降序。
    /// `session_limit == 0` = 不设窗口，返回全部会话。
    ///
    /// 与 [`list_runs`] 差了分页单位与窗口范围。侧栏一行就是一个会话，多轮会话每条都占
    /// 一个 run 名额，按 run 数分页会让「最近 N 条」只凑出远少于 N 个会话；窗口还必须按
    /// 工作区独立，否则活跃工作区会把其它工作区的会话挤出列表（置顶会话也一并消失），
    /// 而 UI 要的是「每个工作区各自的最新 N 个任务」。
    fn list_runs_by_session(
        &self,
        session_limit: u32,
        include_subagents: bool,
    ) -> AgentResult<Vec<RunRecord>>;
    /// 非终态的 Run（daemon 重启后需自愈标记为 FAILED）。
    fn list_unfinished_runs(&self) -> AgentResult<Vec<RunRecord>>;
    /// Atomically commit repaired history, terminal events, and Failed state
    /// for a still-unfinished run. A concurrent terminal transition returns false.
    fn commit_interrupted_run(
        &self,
        run_id: &str,
        messages: Option<&[ChatMessage]>,
        events: &[StoredRunEvent],
    ) -> AgentResult<bool>;
    fn append_event(&self, event: &StoredRunEvent) -> AgentResult<()>;
    /// 批量追加事件（用于高频 `AssistantDelta` 聚合落盘，单事务减少 SQLite 锁争用）。
    fn append_events_batch(&self, events: &[StoredRunEvent]) -> AgentResult<()> {
        for ev in events {
            self.append_event(ev)?;
        }
        Ok(())
    }
    fn list_events(&self, run_id: &str, after_seq: u64) -> AgentResult<Vec<StoredRunEvent>>;
    /// 分页读取 `event_seq > after_seq` 的历史事件（按 seq 升序，至多 `limit` 条）。
    ///
    /// 大会话回放必须走这里：每批短暂持锁、批间让出，避免一次性 `collect`
    /// 整个 run 的全部 payload 时长期占住 SQLite 连接 Mutex，把活 run 的写入 /
    /// 心跳全部排队（表现为客户端 Deadline exceeded / daemon 假死）。
    /// 默认实现退化为全量 `list_events` 后截断，供非 SQLite 后端兜底。
    fn list_events_page(
        &self,
        run_id: &str,
        after_seq: u64,
        limit: u32,
    ) -> AgentResult<Vec<StoredRunEvent>> {
        let mut all = self.list_events(run_id, after_seq)?;
        all.truncate(limit as usize);
        Ok(all)
    }
    /// 该 Run 已持久化的最大 `event_seq`；无事件返回 0。写入器据此续号。
    fn last_event_seq(&self, run_id: &str) -> AgentResult<u64>;
    /// 该 Run 最近一条事件的墙钟时间（`run_events.timestamp_ms` 的最大值）；无事件返回 0。
    /// 假死看门狗据此判断「Executing 的 Run 是否久无动静」。
    fn last_event_at_ms(&self, run_id: &str) -> AgentResult<i64>;
    fn replace_messages(&self, run_id: &str, messages: &[ChatMessage]) -> AgentResult<()>;
    fn load_messages(&self, run_id: &str) -> AgentResult<Vec<ChatMessage>>;

    /// Durable stores can persist file guards atomically with the visible transcript.
    fn replace_messages_with_versions(
        &self,
        run_id: &str,
        messages: &[ChatMessage],
        _changes: &[FileBaseline],
    ) -> AgentResult<()> {
        self.replace_messages(run_id, messages)
    }

    fn load_file_versions(&self, _run_id: &str) -> AgentResult<Vec<FileBaseline>> {
        Ok(Vec::new())
    }

    /// 追加一行模型用量。
    fn record_usage(&self, usage: &UsageRecord) -> AgentResult<()>;
    /// 按条件聚合；返回 `(rows, totals)`，rows 排序见 protobuf `GetUsageResponse`。
    fn query_usage(&self, query: &UsageQuery) -> AgentResult<(Vec<UsageRow>, UsageRow)>;

    /// 响应缓存读取：未过期（`expires_at_ms > now_ms`）才返回。
    fn model_cache_get(&self, cache_key: &str, now_ms: i64) -> AgentResult<Option<String>>;
    /// 响应缓存写入 / 覆盖；同时删除全部已过期条目。
    fn model_cache_put(
        &self,
        cache_key: &str,
        profile: &str,
        response_text: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> AgentResult<()>;

    /// 压缩前 messages 快照；`compaction_id` 与 `ContextCompacted` 事件一致。
    fn put_compaction_archive(&self, archive: &CompactionArchiveRecord) -> AgentResult<()>;
    fn get_compaction_archive(
        &self,
        compaction_id: &str,
    ) -> AgentResult<Option<CompactionArchiveRecord>>;
    fn list_compaction_archives(&self, run_id: &str) -> AgentResult<Vec<CompactionArchiveRecord>>;

    /// 剪枝前 tool 输出全文；键 `(run_id, call_id, original_hash)`。
    fn put_pruned_tool_blob(
        &self,
        run_id: &str,
        call_id: &str,
        original_hash: &str,
        content: &str,
    ) -> AgentResult<()>;
    fn get_pruned_tool_blob(
        &self,
        run_id: &str,
        call_id: &str,
        original_hash: &str,
    ) -> AgentResult<Option<String>>;

    /// 按 `(run_id, call_id)` 取**最近一次**被剪枝/清理前的原文（hash 由实现自行解析）。
    ///
    /// 与 [`SessionStore::get_pruned_tool_blob`] 的分工：那条是「已知 hash 的精确取回」，
    /// 主要服务 UI 恢复；本条是「只知道 call_id 的取回」——模型说不出 hash，
    /// 而 SHA-256 是存储实现细节，不该出现在工具契约里。
    ///
    /// 默认返回 `Ok(None)`（表示本实现不支持反查），是**有意的向后兼容**：
    /// 新增能力不该逼所有实现同步升级。取回工具遇到 `None` 会明确告知模型
    /// 「原文未持久化或不支持反查」，而不是静默返回空串。
    fn get_pruned_tool_blob_by_call(
        &self,
        _run_id: &str,
        _call_id: &str,
    ) -> AgentResult<Option<String>> {
        Ok(None)
    }

    /// Upsert workspace session summary (cross-agent memory).
    fn upsert_workspace_session_summary(
        &self,
        summary: &crate::domain::session_memory::WorkspaceSessionSummary,
    ) -> AgentResult<()>;

    /// Recent session summaries for a workspace, newest first; optionally exclude one session root.
    fn list_workspace_session_summaries(
        &self,
        workspace_root: &str,
        limit: u32,
        exclude_session_root: Option<&str>,
    ) -> AgentResult<Vec<crate::domain::session_memory::WorkspaceSessionSummary>>;

    /// Every run id in a chat session tree (root + follow-ups, parallel branches, subagents).
    /// Empty when the session root is not in the store (deleting such a session must stay a no-op,
    /// not RunNotFound), RunNotFound when it belongs to another workspace.
    fn list_session_run_ids(
        &self,
        workspace_root: &str,
        session_root_run_id: &str,
    ) -> AgentResult<Vec<String>>;

    /// Permanently delete a chat session tree (root + follow-ups, parallel branches, subagents).
    /// Returns deleted run ids (best-effort chronological order).
    fn delete_session(
        &self,
        workspace_root: &str,
        session_root_run_id: &str,
    ) -> AgentResult<Vec<String>>;
}

/// 一次对话压缩的可恢复归档（Context Plane V2）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionArchiveRecord {
    pub compaction_id: String,
    pub run_id: String,
    pub created_at_ms: i64,
    /// 压缩前完整 `run_messages` JSON。
    pub messages_before_json: String,
    /// 被摘要替换的中间段 messages JSON。
    pub replaced_middle_json: String,
    pub summary_text: String,
}
